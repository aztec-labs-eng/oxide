import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { type DeploymentEnvProfile, profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { CANONICAL_ENTRY_POINT_V08, DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import {
  AccountRegistryAbi,
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
  RegistrationTermsAbi,
  deployAccountRegistryAndSIPAFactory,
  deployContract,
  deployOxideAccountFactory,
  deployOxidePaymaster,
  deployRegistrationSIPA,
  deployRegistrationTerms,
  deployResolverVerifierAndZkTranscriptLib,
} from '@oxide/l1-contracts';

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Address, type Hex, createPublicClient, createWalletClient, encodeAbiParameters, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { ZERO_ADDRESS } from '../../lib/deployment_env_manifest.js';
import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const L1_DIR = path.join(REPO_ROOT, 'l1-contracts');

/**
 * The deployment-env-level L1 contracts step. Deploys the version-independent tuple in pure viem and records
 * the addresses under `/oxide/<deployment-env>/shared/*`: the registry stack (resolver-proof verifier +
 * ZKTranscriptLib, OxideAccountFactory, deposit + registration SIPA implementations, AccountRegistry + SIPAFactory,
 * RegistrationTerms, DepositFeeStore) on every deployment env, plus the ERC-4337 stack (OxidePaymaster, EntryPoint
 * pin) where the profile provisions it — zero-address sentinels otherwise. The
 * Pool/subsidy-manager/refund-verifier/OxidePortal tuple is version-scoped and deployed by the per-version `01-l1`
 * step, not here.
 *
 * EntryPoint is PINNED, not deployed: env targets a real chain that already hosts the canonical v0.8
 * EntryPoint, so the step verifies its presence and binds the Paymaster to it.
 *
 * Idempotent: a no-op once all six addresses are recorded, unless --force.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const force = opts?.force ?? process.argv.includes('--force');
  const verify = process.argv.includes('--verify');
  const profile = profileFor(deploymentEnv);
  const state = DeploymentEnvState.forDeploymentEnv(deploymentEnv);

  if (!force && (await state.hasContracts())) {
    console.log('Env contracts already deployed (use --force to redeploy):', await state.getContracts());
    if (verify) {
      await verifyDeploymentEnvContracts(state, profile);
    }
    return;
  }

  const [chainId, l1RpcUrl, deployerKey, domainOwnerKey] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.deployerKey(),
    state.domainOwnerKey(),
  ]);

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const deployer = privateKeyToAccount(deployerKey as Hex);
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const wallet = createWalletClient({ account: deployer, chain, transport: http(l1RpcUrl) });

  const balance = await publicClient.getBalance({ address: deployer.address });
  if (balance === 0n) {
    throw new Error(`deployment-env deployer ${deployer.address} has zero balance on chain ${chainId}. Fund it.`);
  }

  // domainOwner signs AccountRegistry NameClaims; the AccountRegistry immutable binds to it.
  const domainOwnerAccount = privateKeyToAccount(domainOwnerKey as Hex);
  const domainOwner = domainOwnerAccount.address;

  console.error(`Deploying deployment-env contracts on chain ${chainId} as ${deployer.address}`);

  // ── AccountRegistry stack (every deployment env) ────────────────────────────────────────────────
  const { verifier: resolverProofVerifier, zkTranscriptLib } = await deployResolverVerifierAndZkTranscriptLib(
    wallet,
    publicClient,
  );
  const accountFactory = await deployOxideAccountFactory(wallet, publicClient);
  const { accountRegistry, sipaFactory, depositSIPAImplementation } = await deployAccountRegistryAndSIPAFactory(
    wallet,
    publicClient,
    resolverProofVerifier,
    domainOwner,
    accountFactory,
  );

  const registrationSIPAImplementation = await deployRegistrationSIPA(wallet, publicClient);
  const feeToken = (await state.token()) as Address;
  const registrationMin = BigInt(parseStringFlag(process.argv, 'registration-min') ?? '0');
  const registrationFee = BigInt(parseStringFlag(process.argv, 'registration-fee') ?? '0');
  const registrationTerms = await deployRegistrationTerms(
    wallet,
    publicClient,
    accountRegistry,
    registrationSIPAImplementation,
    feeToken,
    registrationMin,
    registrationFee,
    domainOwner,
  );
  const domainOwnerWallet = createWalletClient({ account: domainOwnerAccount, chain, transport: http(l1RpcUrl) });
  const blessImplementationHash = await domainOwnerWallet.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'addSIPAImplementation',
    args: [registrationSIPAImplementation],
  });
  await publicClient.waitForTransactionReceipt({ hash: blessImplementationHash });
  const setTermsHash = await domainOwnerWallet.writeContract({
    address: accountRegistry,
    abi: AccountRegistryAbi,
    functionName: 'setRegistrationTerms',
    args: [registrationTerms],
  });
  await publicClient.waitForTransactionReceipt({ hash: setTermsHash });

  const depositFeeStore = await deployContract(wallet, publicClient, DepositFeeStoreAbi, DepositFeeStoreBytecode, []);

  // ── Account abstraction (profile-gated) ───────────────────────────────────────
  let paymaster: string = ZERO_ADDRESS;
  let entryPoint: Address = ZERO_ADDRESS as Address;
  if (profile.deploysAccountAbstraction) {
    entryPoint = (parseStringFlag(process.argv, 'entry-point') ?? CANONICAL_ENTRY_POINT_V08) as Address;

    // EntryPoint is pinned; the deployment env's chain must already host it.
    const code = await publicClient.getCode({ address: entryPoint });
    if (!code || code === '0x') {
      throw new Error(
        `EntryPoint ${entryPoint} has no code on chain ${chainId} — pin a chain hosting the v0.8 EntryPoint.`,
      );
    }

    // paymasterSigner signs sponsorships and bundler is the paymaster's authorized bundler.
    const [paymasterSignerKey, bundlerKey] = await Promise.all([state.paymasterSignerKey(), state.bundlerKey()]);
    const paymasterSigner = privateKeyToAccount(paymasterSignerKey as Hex).address;
    const bundler = privateKeyToAccount(bundlerKey as Hex).address;

    paymaster = await deployOxidePaymaster(wallet, publicClient, entryPoint, paymasterSigner, bundler);
  } else {
    console.error(
      `Account abstraction not provisioned (deployment env profile: ${deploymentEnv}) — recording zero-address ` +
        `paymaster/entryPoint sentinels.`,
    );
  }

  await state.writeContracts({
    accountRegistry,
    registrationTerms,
    paymaster,
    accountFactory,
    resolverProofVerifier,
    depositFeeStore,
    entryPoint,
    sipaFactory,
    zkTranscriptLib,
  });

  console.error(
    `\nEnv contracts deployed: registry=${accountRegistry} registrationTerms=${registrationTerms} ` +
      `depositSIPAImplementation=${depositSIPAImplementation} ` +
      `registrationSIPAImplementation=${registrationSIPAImplementation} ` +
      `paymaster=${paymaster} accountFactory=${accountFactory} ` +
      `resolverProofVerifier=${resolverProofVerifier} depositFeeStore=${depositFeeStore} ` +
      `sipaFactory=${sipaFactory} zkTranscriptLib=${zkTranscriptLib}`,
  );

  if (verify) {
    await verifyDeploymentEnvContracts(state, profile);
  }
}

/**
 * Source verification of the deployment env contracts on the explorer with explicit constructor args. The two
 * library-linked contracts (AccountRegistry → SIPAFactory, resolver verifier → ZKTranscriptLib) get the
 * library address — persisted at deploy time — passed via `--libraries`. `--guess-constructor-args`
 * is avoided: its strict local bytecode match rejects the link-patched code.
 */
async function verifyDeploymentEnvContracts(state: DeploymentEnvState, profile: DeploymentEnvProfile): Promise<void> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no deployment-env contracts recorded to verify — run 01-contracts first.');
  }
  const [chainId, l1RpcUrl, etherscanKey, domainOwnerKey] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.etherscanApiKey(),
    state.domainOwnerKey(),
  ]);
  if (chainId === '31337') {
    console.error('Local dev chain — skipping source verification.');
    return;
  }
  if (!etherscanKey) {
    console.error('No Etherscan API key (secret oxide/<deployment-env>/etherscan-api-key) — skipping verification.');
    return;
  }

  const forgeEnv: NodeJS.ProcessEnv = { ...process.env, L1_RPC_URL: l1RpcUrl, ETHERSCAN_API_KEY: etherscanKey };
  const threeAddr = (a: Address, b: Address, c: Address): Hex =>
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [a, b, c]);
  const fourAddr = (a: Address, b: Address, c: Address, d: Address): Hex =>
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'address' }, { type: 'address' }],
      [a, b, c, d],
    );
  const domainOwner = privateKeyToAccount(domainOwnerKey as Hex).address;
  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const depositSIPAImplementation = await publicClient.readContract({
    address: contracts.accountRegistry as Address,
    abi: AccountRegistryAbi,
    functionName: 'depositSIPAImplementation',
  });

  const SIPA_FACTORY = 'src/periphery/SIPAFactory.sol:SIPAFactory';
  const ZK_TRANSCRIPT_LIB = 'src/generated/ResolverVerifier.sol:ZKTranscriptLib';

  console.error('== Verify deployment-env contracts on the explorer (best-effort; re-run with --verify to retry) ==');

  // Plain (un-linked) contracts: explicit constructor args, no libraries. The AA pair only exists
  // on profiles that provision it (zero-address sentinels otherwise).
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
  forgeVerify(forgeEnv, chainId, depositSIPAImplementation, 'src/periphery/DepositSIPA.sol:DepositSIPA');

  if (contracts.registrationTerms) {
    const termsAddress = contracts.registrationTerms as Address;
    const terms = { address: termsAddress, abi: RegistrationTermsAbi } as const;
    const [registrationSIPAImplementation, feeToken, registrationMin, registrationFee, beneficiary] = await Promise.all(
      [
        publicClient.readContract({ ...terms, functionName: 'REGISTRATION_SIPA_IMPLEMENTATION' }),
        publicClient.readContract({ ...terms, functionName: 'FEE_TOKEN' }),
        publicClient.readContract({ ...terms, functionName: 'REGISTRATION_MIN' }),
        publicClient.readContract({ ...terms, functionName: 'REGISTRATION_FEE' }),
        publicClient.readContract({ ...terms, functionName: 'BENEFICIARY' }),
      ],
    );
    forgeVerify(
      forgeEnv,
      chainId,
      registrationSIPAImplementation,
      'src/periphery/RegistrationSIPA.sol:RegistrationSIPA',
    );
    forgeVerify(forgeEnv, chainId, termsAddress, 'src/periphery/RegistrationTerms.sol:RegistrationTerms', {
      ctorArgs: encodeAbiParameters(
        [
          { type: 'address' },
          { type: 'address' },
          { type: 'address' },
          { type: 'uint256' },
          { type: 'uint256' },
          { type: 'address' },
        ],
        [
          contracts.accountRegistry as Address,
          registrationSIPAImplementation,
          feeToken,
          registrationMin,
          registrationFee,
          beneficiary,
        ],
      ),
    });
  }

  // Library-linked contracts: verify the library, then the contract with the persisted --libraries.
  if (contracts.sipaFactory) {
    forgeVerify(forgeEnv, chainId, contracts.sipaFactory, SIPA_FACTORY);
    forgeVerify(forgeEnv, chainId, contracts.accountRegistry, 'src/periphery/AccountRegistry.sol:AccountRegistry', {
      ctorArgs: fourAddr(
        contracts.resolverProofVerifier as Address,
        domainOwner,
        contracts.accountFactory as Address,
        depositSIPAImplementation,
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
      '  NOTE: linked-library addresses not recorded for this deployment env — re-deploy 01-contracts (or backfill ' +
        'shared/sipa-factory + shared/zk-transcript-lib) to verify the AccountRegistry + resolver verifier.',
    );
  }
}

/** Run `forge verify-contract` for one target, best-effort (a failure warns rather than aborts). */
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

runAsScript(import.meta.url, run);
