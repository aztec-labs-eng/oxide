import { createEthereumChain } from '@aztec/ethereum/chain';

import { deployerAccount } from '@oxide/deploy-lib/deployer_account.js';
import { type Env, parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { type EnvProfile, profileFor } from '@oxide/deploy-lib/env_profile.js';
import { isUnfunded } from '@oxide/deploy-lib/funding.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { CANONICAL_ENTRY_POINT_V08, ResolverState } from '@oxide/deploy-lib/resolver_state.js';
import {
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
  deployAccountRegistryAndSIPAFactory,
  deployContract,
  deployOxideAccountFactory,
  deployOxidePaymaster,
  deployResolverVerifierAndZkTranscriptLib,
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

/**
 * The resolver L1 contracts step. Deploys the version-independent tuple in pure viem and records
 * the addresses under `/oxide/<env>/shared/*`: the registry stack (resolver-proof verifier +
 * ZKTranscriptLib, AccountRegistry + SIPAFactory, DepositFeeStore) on every env, plus the ERC-4337 stack
 * (OxidePaymaster, OxideAccountFactory, EntryPoint pin) where the profile provisions it —
 * zero-address sentinels otherwise. The Pool/subsidy-manager/refund-verifier/OxidePortal tuple is
 * version-scoped and deployed by the per-version `portal-contracts` step, not here.
 *
 * EntryPoint is PINNED, not deployed: env targets a real chain that already hosts the canonical v0.8
 * EntryPoint, so the step verifies its presence and binds the Paymaster to it.
 *
 * `AccountRegistry.domainOwner` is an input where the profile says `supplied` (`--domain-owner 0x…`, or the
 * seeded `resolver/domain-owner` slot): we deploy the registry and hold no authority inside it. It is
 * recorded to SSM either way, so a re-run and the source verification bind the same address without
 * reading a key.
 *
 * `--aztec-node-url <url>` persists the env's Aztec node here on first run; everything downstream reads it
 * back from SSM. An environment targets one Aztec network, so it is env state, not version state.
 *
 * Idempotent: a no-op once all six addresses are recorded, unless --force.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const force = opts?.force ?? process.argv.includes('--force');
  const verify = process.argv.includes('--verify');
  const profile = profileFor(env);
  const state = ResolverState.forEnv(env);

  // `--aztec-node-url` persists the env's Aztec node on first run and is read back from SSM thereafter — the
  // same first-run-persist shape as `ens`'s `--ens-domain`. It is env-scoped because an environment targets
  // one Aztec network; what varies per release is the rollup-version pin, which stays with the version.
  const nodeUrlFlag = parseStringFlag(process.argv, 'aztec-node-url');
  if (nodeUrlFlag) {
    if (!/^https?:\/\//.test(nodeUrlFlag)) {
      throw new Error('--aztec-node-url must be an http(s) URL.');
    }
    await state.writeAztecNodeUrl(nodeUrlFlag);
  }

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

  // A NameClaim is `ECDSA.recover(...) == domainOwner` with no EIP-1271 fallback, and the owner is a
  // constructor arg, so a contract here is only fixable by redeploying the registry.
  const ownerCode = await publicClient.getCode({ address: domainOwner });
  if (ownerCode && ownerCode !== '0x') {
    throw new Error(
      `domain owner ${domainOwner} is a contract, and AccountRegistry checks a NameClaim with ECDSA.recover ` +
        '— it must be an EOA, or no name in this registry can ever be claimed.',
    );
  }

  console.error(`Deploying env contracts on chain ${chainId} as ${deployer.address}, domainOwner=${domainOwner}`);

  // ── AccountRegistry stack (every env) ────────────────────────────────────────────────
  const { verifier: resolverProofVerifier, zkTranscriptLib } = await deployResolverVerifierAndZkTranscriptLib(
    wallet,
    publicClient,
  );
  const { accountRegistry, sipaFactory } = await deployAccountRegistryAndSIPAFactory(
    wallet,
    publicClient,
    resolverProofVerifier,
    domainOwner,
  );
  const depositFeeStore = await deployContract(wallet, publicClient, DepositFeeStoreAbi, DepositFeeStoreBytecode, []);

  // ── Account abstraction (profile-gated) ───────────────────────────────────────
  let paymaster: string = ZERO_ADDRESS;
  let accountFactory: string = ZERO_ADDRESS;
  let entryPoint: Address = ZERO_ADDRESS as Address;
  if (profile.deploysAccountAbstraction) {
    entryPoint = (parseStringFlag(process.argv, 'entry-point') ?? CANONICAL_ENTRY_POINT_V08) as Address;

    // EntryPoint is pinned; the env's chain must already host it.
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
    accountFactory = await deployOxideAccountFactory(wallet, publicClient);
  } else {
    // ClaimFPC binds the factory and its clone implementation immutably, so the beneficiary cannot be
    // derived without them — keep an externally-deployed factory rather than clobbering it to zero.
    accountFactory = (await state.suppliedAccountFactory()) ?? ZERO_ADDRESS;
    console.error(
      accountFactory === ZERO_ADDRESS
        ? `Account abstraction not provisioned (env profile: ${env}) and no resolver/account-factory seeded ` +
            '— recording zero-address sentinels. The FPC beneficiary cannot be derived until it is seeded.'
        : `Account abstraction not provisioned (env profile: ${env}) — keeping seeded factory ${accountFactory}.`,
    );
  }

  await state.writeDomainOwner(domainOwner);
  await state.writeContracts({
    accountRegistry,
    paymaster,
    accountFactory,
    resolverProofVerifier,
    depositFeeStore,
    entryPoint,
    sipaFactory,
    zkTranscriptLib,
  });

  console.error(
    `\nEnv contracts deployed: registry=${accountRegistry} paymaster=${paymaster} accountFactory=${accountFactory} ` +
      `resolverProofVerifier=${resolverProofVerifier} depositFeeStore=${depositFeeStore} ` +
      `sipaFactory=${sipaFactory} zkTranscriptLib=${zkTranscriptLib}`,
  );

  if (verify) {
    await verifyAppContracts(state, profile);
  }
}

/**
 * The address the AccountRegistry is deployed with as its `domainOwner` — the signer of every NameClaim in
 * it. The profile decides, and nothing else: a `generated` env always derives it from its own hot
 * `domain-owner-key` and ignores any seeded input, so it cannot be flipped external by a stray value; a
 * `supplied` env takes the input and we never hold the key. The recorded output is the last resort, which is
 * what lets `--verify` reproduce the constructor arg on an env deployed before the slot existed.
 */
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
        '(`oxide secrets`).',
    );
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(supplied)) {
    throw new Error(`domain owner '${supplied}' is not a 20-byte 0x address.`);
  }
  return supplied as Address;
}

/**
 * Source verification of the env contracts on the explorer with explicit constructor args. The two
 * library-linked contracts (AccountRegistry → SIPAFactory, resolver verifier → ZKTranscriptLib) get the
 * library address — persisted at deploy time — passed via `--libraries`. `--guess-constructor-args`
 * is avoided: its strict local bytecode match rejects the link-patched code.
 */
async function verifyAppContracts(state: ResolverState, profile: EnvProfile): Promise<void> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no env contracts recorded to verify — run registry-contracts first.');
  }
  const [chainId, l1RpcUrl, etherscanKey, domainOwner] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.etherscanApiKey(),
    resolveDomainOwner(state, profile),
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
  const twoAddr = (a: Address, b: Address): Hex =>
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [a, b]);
  const threeAddr = (a: Address, b: Address, c: Address): Hex =>
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [a, b, c]);

  const SIPA_FACTORY = 'src/periphery/SIPAFactory.sol:SIPAFactory';
  const ZK_TRANSCRIPT_LIB = 'src/generated/ResolverVerifier.sol:ZKTranscriptLib';

  console.error('== Verify env contracts on the explorer (best-effort; re-run with --verify to retry) ==');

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

  // Library-linked contracts: verify the library, then the contract with the persisted --libraries.
  if (contracts.sipaFactory) {
    forgeVerify(forgeEnv, chainId, contracts.sipaFactory, SIPA_FACTORY);
    forgeVerify(forgeEnv, chainId, contracts.accountRegistry, 'src/periphery/AccountRegistry.sol:AccountRegistry', {
      ctorArgs: twoAddr(contracts.resolverProofVerifier as Address, domainOwner),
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

/** The resolver deployer pays for every contract here, and this is the first thing it pays for. */
export function preconditions(opts: { env: Env }): Precondition[] {
  const state = ResolverState.forEnv(opts.env);
  const profile = profileFor(opts.env);
  return [
    {
      name: 'domain-owner-seeded',
      check: async () => {
        if (profile.domainOwner === 'generated') {
          return undefined; // The env derives it from its own key.
        }
        const owner = (await state.suppliedDomainOwner()) ?? (await state.getDomainOwner());
        return owner
          ? undefined
          : `no domain owner for '${opts.env}' — seed oxide/${opts.env}/resolver/domain-owner (\`oxide secrets\`). ` +
              'The AccountRegistry takes it as a constructor arg, so a wrong value means redeploying it.';
      },
    },
    {
      name: 'resolver-deployer-funded',
      check: async () => {
        const address = await state.signingKeyAddress('deployer');
        if (!address) {
          return undefined; // No KMS key here: the raw-key path supplies the deployer instead.
        }
        return (await isUnfunded(await state.l1RpcUrl(), address))
          ? `resolver deployer ${address} is unfunded — it broadcasts every contract in this step.`
          : undefined;
      },
    },
  ];
}

runAsScript(import.meta.url, run);
