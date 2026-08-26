import { createEthereumChain } from '@aztec/ethereum/chain';

import { deployerAccount } from '@oxide/deploy-lib/deployer_account.js';
import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { type EnvProfile, profileFor } from '@oxide/deploy-lib/env_profile.js';
import { isUnfunded } from '@oxide/deploy-lib/funding.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { CANONICAL_ENTRY_POINT_V08, ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import {
  AccountRegistryAbi,
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
  deployAccountRegistryAndSIPAFactory,
  deployContract,
  deployOxideAccountFactory,
  deployOxidePaymaster,
  deployRegistrationController,
  deployResolverVerifierAndZkTranscriptLib,
  transferDomainOwnership,
} from '@oxide/l1-contracts';

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Address, type Hex, createPublicClient, createWalletClient, encodeAbiParameters, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../../lib/entrypoint.js';
import { ZERO_ADDRESS } from '../../lib/env_manifest.js';
import type { StepOpts } from '../cli_args.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const L1_DIR = path.join(REPO_ROOT, 'l1-contracts');

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const force = opts?.force ?? process.argv.includes('--force');
  const verify = process.argv.includes('--verify');
  const profile = profileFor(env);
  const state = ResolverState.forEnv(env);

  if (!force && (await state.hasContracts())) {
    console.log('Env contracts already deployed (use --force to redeploy):', await state.getContracts());
    if (verify) {
      await verifyAppContracts(state, profile);
    }
    return;
  }

  const [chainId, l1RpcUrl, deployer, domainOwner] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    deployerAccount(state),
    resolveDomainOwner(state, profile),
  ]);

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const wallet = createWalletClient({ account: deployer, chain, transport: http(l1RpcUrl) });

  const balance = await publicClient.getBalance({ address: deployer.address });
  if (balance === 0n) {
    throw new Error(`env deployer ${deployer.address} has zero balance on chain ${chainId}. Fund it.`);
  }

  const ownerCode = await publicClient.getCode({ address: domainOwner });
  if (ownerCode && ownerCode !== '0x') {
    throw new Error(
      `domain owner ${domainOwner} is a contract, and AccountRegistry checks a NameClaim with ECDSA.recover ` +
        '— it must be an EOA, or no name in this registry can ever be claimed.',
    );
  }

  // Supplied owners are external EOAs whose key the deploy does not hold. Use the deployer as a temporary owner so it
  // can bless the registration controller, then transfer to the supplied owner before recording the deployment.
  const registryOwner = profile.domainOwner === 'supplied' ? deployer.address : domainOwner;

  console.error(`Deploying env contracts on chain ${chainId} as ${deployer.address}, domainOwner=${domainOwner}`);

  const { verifier: resolverProofVerifier, zkTranscriptLib } = await deployResolverVerifierAndZkTranscriptLib(
    wallet,
    publicClient,
  );

  // The AccountRegistry's registration path deploys each owner's 4337 account through this factory and its
  // constructor binds to it, so the factory is deployed first and on every profile — even where account abstraction
  // is otherwise not provisioned. The paymaster below reuses this same factory.
  const accountFactory = await deployOxideAccountFactory(wallet, publicClient);

  const { accountRegistry, sipaFactory } = await deployAccountRegistryAndSIPAFactory(
    wallet,
    publicClient,
    resolverProofVerifier,
    registryOwner,
    accountFactory,
  );

  // Registration-fee wiring. Payment policy lives in a separate RegistrationController contract the registry blesses, so
  // the fee schedule can roll without redeploying the registry or re-pinning names. The fee is paid in the shared
  // bridge underlying (the funder's input token); the beneficiary allowlist is seeded with the operator as id 0, and
  // the operator adds the real FPC funder via `addBeneficiary` once the per-version funder exists. Floor/fee amounts
  // come from flags (default 0).
  const feeToken = (await state.token()) as Address;
  const registrationMin = BigInt(parseStringFlag(process.argv, 'registration-min') ?? '0');
  const registrationFee = BigInt(parseStringFlag(process.argv, 'registration-fee') ?? '0');
  const registrationController = await deployRegistrationController(
    wallet,
    publicClient,
    accountRegistry,
    feeToken,
    registrationMin,
    registrationFee,
    domainOwner,
  );
  // Bless the terms contract as the registry's sole registration writer (domain-owner gated). Generated-owner envs
  // sign with their dedicated hot owner; supplied-owner envs are still temporarily owned by the deployer here.
  const controllerOwner =
    profile.domainOwner === 'supplied' ? deployer : privateKeyToAccount((await state.domainOwnerKey()) as Hex);
  const controllerOwnerWallet = createWalletClient({ account: controllerOwner, chain, transport: http(l1RpcUrl) });
  const setTermsHash = await controllerOwnerWallet.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'setRegistrationController',
    args: [registrationController],
  });
  await publicClient.waitForTransactionReceipt({ hash: setTermsHash });
  if (registryOwner.toLowerCase() !== domainOwner.toLowerCase()) {
    await transferDomainOwnership(controllerOwnerWallet, publicClient, accountRegistry, domainOwner);
  }

  const depositFeeStore = await deployContract(wallet, publicClient, DepositFeeStoreAbi, DepositFeeStoreBytecode, []);

  let paymaster: string = ZERO_ADDRESS;
  let entryPoint: Address = ZERO_ADDRESS as Address;
  if (profile.deploysAccountAbstraction) {
    entryPoint = (parseStringFlag(process.argv, 'entry-point') ?? CANONICAL_ENTRY_POINT_V08) as Address;

    const code = await publicClient.getCode({ address: entryPoint });
    if (!code || code === '0x') {
      throw new Error(
        `EntryPoint ${entryPoint} has no code on chain ${chainId} — pin a chain hosting the v0.8 EntryPoint.`,
      );
    }

    const [paymasterSignerKey, bundlerKey] = await Promise.all([state.paymasterSignerKey(), state.bundlerKey()]);
    const paymasterSigner = privateKeyToAccount(paymasterSignerKey as Hex).address;
    const bundler = privateKeyToAccount(bundlerKey as Hex).address;

    paymaster = await deployOxidePaymaster(wallet, publicClient, entryPoint, paymasterSigner, bundler);
  } else {
    console.error(
      `Account abstraction not otherwise provisioned (env profile: ${env}) — recording zero-address ` +
        `paymaster/entryPoint sentinels; registration uses account factory ${accountFactory}.`,
    );
  }

  await state.writeDomainOwner(domainOwner);
  await state.writeContracts({
    accountRegistry,
    registrationController,
    paymaster,
    accountFactory,
    resolverProofVerifier,
    depositFeeStore,
    entryPoint,
    sipaFactory,
    zkTranscriptLib,
  });

  console.error(
    `\nEnv contracts deployed: registry=${accountRegistry} registrationController=${registrationController} ` +
      `paymaster=${paymaster} accountFactory=${accountFactory} ` +
      `resolverProofVerifier=${resolverProofVerifier} depositFeeStore=${depositFeeStore} ` +
      `sipaFactory=${sipaFactory} zkTranscriptLib=${zkTranscriptLib}`,
  );

  if (verify) {
    await verifyAppContracts(state, profile);
  }
}

async function resolveDomainOwner(state: ResolverState, profile: EnvProfile): Promise<Address> {
  if (profile.domainOwner === 'generated') {
    if (await state.suppliedDomainOwner()) {
      console.error(
        `  WARNING: a domain owner is seeded for '${profile.env}', whose profile generates its own — ignoring ` +
          'it. To hand this registry over, deploy and then transfer (--domain-owner-transfer-to).',
      );
    }
    return privateKeyToAccount((await state.domainOwnerKey()) as Hex).address;
  }

  const supplied =
    parseStringFlag(process.argv, 'domain-owner') ??
    (await state.suppliedDomainOwner()) ??
    (await state.getDomainOwner());
  if (!supplied) {
    throw new Error(
      `no domain owner for '${profile.env}': we deploy the AccountRegistry but hold no authority inside ` +
        `it. Pass --domain-owner 0x…, or seed the oxide/${profile.env}/resolver/domain-owner slot ` +
        '(`oxide resolver secrets`).',
    );
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(supplied)) {
    throw new Error(`domain owner '${supplied}' is not a 20-byte 0x address.`);
  }
  return supplied as Address;
}

async function verifyAppContracts(state: ResolverState, profile: EnvProfile): Promise<void> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no env contracts recorded to verify — run registry-contracts first.');
  }
  const [chainId, l1RpcUrl, etherscanKey, domainOwner, deployer] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.etherscanApiKey(),
    resolveDomainOwner(state, profile),
    deployerAccount(state),
  ]);
  if (chainId === '31337') {
    console.error('Local dev chain — skipping source verification.');
    return;
  }
  if (!etherscanKey) {
    console.error('No Etherscan API key (secret oxide/<env>/etherscan-api-key) — skipping verification.');
    return;
  }

  const forgeEnv: NodeJS.ProcessEnv = { ...process.env, L1_RPC_URL: l1RpcUrl, ETHERSCAN_API_KEY: etherscanKey };
  const threeAddr = (a: Address, b: Address, c: Address): Hex =>
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [a, b, c]);
  // AccountRegistry ctor: (verifier, domainOwner, factory) — payment terms moved to RegistrationController.
  const registryCtorArgs = (verifier: Address, owner: Address, factory: Address): Hex =>
    threeAddr(verifier, owner, factory);
  // RegistrationController ctor: (registry, feeToken, registrationMin, registrationFee, initialBeneficiary).
  const registrationControllerCtorArgs = (
    registry: Address,
    token: Address,
    min: bigint,
    fee: bigint,
    beneficiary: Address,
  ): Hex =>
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' }],
      [registry, token, min, fee, beneficiary],
    );
  const registryOwner = profile.domainOwner === 'supplied' ? deployer.address : domainOwner;
  const feeToken = (await state.token()) as Address;
  const registrationMin = BigInt(parseStringFlag(process.argv, 'registration-min') ?? '0');
  const registrationFee = BigInt(parseStringFlag(process.argv, 'registration-fee') ?? '0');

  const SIPA_FACTORY = 'src/periphery/SIPAFactory.sol:SIPAFactory';
  const ZK_TRANSCRIPT_LIB = 'src/generated/ResolverVerifier.sol:ZKTranscriptLib';

  console.error('== Verify env contracts on the explorer (best-effort; re-run with --verify to retry) ==');

  if (profile.deploysAccountAbstraction) {
    const [paymasterSignerKey, bundlerKey] = await Promise.all([state.paymasterSignerKey(), state.bundlerKey()]);
    const paymasterSigner = privateKeyToAccount(paymasterSignerKey as Hex).address;
    const bundler = privateKeyToAccount(bundlerKey as Hex).address;
    forgeVerify(forgeEnv, chainId, contracts.paymaster, 'src/periphery/OxidePaymaster.sol:OxidePaymaster', {
      ctorArgs: threeAddr(contracts.entryPoint as Address, paymasterSigner, bundler),
    });
    forgeVerify(
      forgeEnv,
      chainId,
      contracts.accountFactory,
      'src/periphery/OxideAccountFactory.sol:OxideAccountFactory',
    );
  }
  forgeVerify(forgeEnv, chainId, contracts.depositFeeStore, 'src/periphery/DepositFeeStore.sol:DepositFeeStore');

  // RegistrationController: a plain (un-linked) contract holding the registration payment policy.
  if (contracts.registrationController) {
    forgeVerify(
      forgeEnv,
      chainId,
      contracts.registrationController,
      'src/periphery/RegistrationController.sol:RegistrationController',
      {
        ctorArgs: registrationControllerCtorArgs(
          contracts.accountRegistry as Address,
          feeToken,
          registrationMin,
          registrationFee,
          domainOwner,
        ),
      },
    );
  }

  // Library-linked contracts: verify the library, then the contract with the persisted --libraries.
  if (contracts.sipaFactory) {
    forgeVerify(forgeEnv, chainId, contracts.sipaFactory, SIPA_FACTORY);
    forgeVerify(forgeEnv, chainId, contracts.accountRegistry, 'src/periphery/AccountRegistry.sol:AccountRegistry', {
      ctorArgs: registryCtorArgs(
        contracts.resolverProofVerifier as Address,
        registryOwner,
        contracts.accountFactory as Address,
      ),
      library: `${SIPA_FACTORY}:${contracts.sipaFactory}`,
    });
  }
  if (contracts.zkTranscriptLib) {
    forgeVerify(forgeEnv, chainId, contracts.zkTranscriptLib, ZK_TRANSCRIPT_LIB);
    forgeVerify(forgeEnv, chainId, contracts.resolverProofVerifier, 'src/generated/ResolverVerifier.sol:HonkVerifier', {
      library: `${ZK_TRANSCRIPT_LIB}:${contracts.zkTranscriptLib}`,
    });
  }
  if (!contracts.sipaFactory || !contracts.zkTranscriptLib) {
    console.error(
      '  NOTE: linked-library addresses not recorded for this env — re-deploy registry-contracts (or backfill ' +
        'shared/sipa-factory + shared/zk-transcript-lib) to verify the AccountRegistry + resolver verifier.',
    );
  }
}

function forgeVerify(
  forgeEnv: NodeJS.ProcessEnv,
  chainId: string,
  address: string,
  source: string,
  opts: { ctorArgs?: Hex; library?: string } = {},
): void {
  const args = ['verify-contract', address, source, '--chain', chainId, '--rpc-url', 'l1', '--watch'];
  if (opts.library) {
    args.push('--libraries', opts.library);
  }
  if (opts.ctorArgs) {
    args.push('--constructor-args', opts.ctorArgs);
  }
  try {
    execFileSync('forge', args, { cwd: L1_DIR, env: forgeEnv, stdio: 'inherit' });
  } catch {
    console.error(`  WARNING: verification of ${source} @ ${address} did not complete.`);
  }
}

export function preconditions(opts: { env: Env }): Precondition[] {
  const state = ResolverState.forEnv(opts.env);
  const profile = profileFor(opts.env);
  return [
    {
      name: 'aztec-node-seeded',
      producedBy: 'resolver:seed',
      check: async () =>
        (await state.getAztecNodeUrl())
          ? undefined
          : `no Aztec node recorded — run 'oxide resolver seed --env ${opts.env} --aztec-node-url <url>'.`,
    },
    {
      name: 'domain-owner-seeded',
      check: async () => {
        if (profile.domainOwner === 'generated') {
          return undefined;
        }
        const owner = (await state.suppliedDomainOwner()) ?? (await state.getDomainOwner());
        return owner
          ? undefined
          : `no domain owner for '${opts.env}' — seed oxide/${opts.env}/resolver/domain-owner (\`oxide resolver secrets\`). ` +
              'The AccountRegistry takes it as a constructor arg, so a wrong value means redeploying it.';
      },
    },
    {
      name: 'resolver-deployer-funded',
      producedBy: 'env:fund',
      check: async () => {
        const address = await state.signingKeyAddress('deployer');
        if (!address) {
          return undefined;
        }
        return (await isUnfunded(await state.l1RpcUrl(), address))
          ? `resolver deployer ${address} is unfunded — it broadcasts every contract in this step.`
          : undefined;
      },
    },
  ];
}

runAsScript(import.meta.url, run);
