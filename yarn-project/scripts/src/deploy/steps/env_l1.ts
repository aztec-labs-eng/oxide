import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/aws_env.js';
import { type EnvProfile, profileFor } from '@oxide/deploy-lib/env_profile.js';
import { CANONICAL_ENTRY_POINT_V08, EnvState } from '@oxide/deploy-lib/env_state.js';
import {
  CHAINALYSIS_SANCTIONS_LIST,
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
  deployAccountRegistryAndSIPAFactory,
  deployContract,
  deployMockSanctionsList,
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
import { ZERO_ADDRESS } from '../../lib/env_registry.js';
import type { StepOpts } from '../cli_args.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const L1_DIR = path.join(REPO_ROOT, 'l1-contracts');

/**
 * The env-level L1 contracts step. Deploys the version-independent tuple in pure viem and records
 * the addresses under `/oxide/<env>/shared/*`: the registry stack (resolver-proof verifier +
 * ZKTranscriptLib, AccountRegistry + SIPAFactory, DepositFeeStore) on every env, plus the ERC-4337 stack
 * (OxidePaymaster, OxideAccountFactory, EntryPoint pin) where the profile provisions it —
 * zero-address sentinels otherwise. The Pool/subsidy-manager/refund-verifier/OxidePortal tuple is
 * version-scoped and deployed by the per-version `01-l1` step, not here.
 *
 * EntryPoint is PINNED, not deployed: env targets a real chain that already hosts the canonical v0.8
 * EntryPoint, so the step verifies its presence and binds the Paymaster to it.
 *
 * Idempotent: a no-op once all six addresses are recorded, unless --force.
 */
export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const force = opts?.force ?? process.argv.includes('--force');
  const verify = process.argv.includes('--verify');
  const profile = profileFor(env);
  const state = EnvState.forEnv(env);

  if (!force && (await state.hasContracts())) {
    console.log('Env contracts already deployed (use --force to redeploy):', await state.getContracts());
    if (verify) {
      await verifyEnvContracts(state, profile);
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
    throw new Error(`env deployer ${deployer.address} has zero balance on chain ${chainId}. Fund it.`);
  }

  // domainOwner signs AccountRegistry NameClaims; the AccountRegistry immutable binds to it.
  const domainOwner = privateKeyToAccount(domainOwnerKey as Hex).address;

  console.error(`Deploying env contracts on chain ${chainId} as ${deployer.address}`);

  // ── AccountRegistry stack (every env) ────────────────────────────────────────────────
  const { verifier: resolverProofVerifier, zkTranscriptLib } = await deployResolverVerifierAndZkTranscriptLib(
    wallet,
    publicClient,
  );
  // Sanctions oracle baked into every SIPA the registry predicts: the Chainalysis deployment on mainnet, a
  // deploy-owned mock everywhere else.
  const sanctionsList =
    chainId === '1' ? CHAINALYSIS_SANCTIONS_LIST : await deployMockSanctionsList(wallet, publicClient);
  const { accountRegistry, sipaFactory } = await deployAccountRegistryAndSIPAFactory(
    wallet,
    publicClient,
    resolverProofVerifier,
    domainOwner,
    sanctionsList,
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
    console.error(`Account abstraction not provisioned (env profile: ${env}) — recording zero-address sentinels.`);
  }

  await state.writeContracts({
    accountRegistry,
    paymaster,
    accountFactory,
    resolverProofVerifier,
    depositFeeStore,
    entryPoint,
    sipaFactory,
    zkTranscriptLib,
    sanctionsList,
  });

  console.error(
    `\nEnv contracts deployed: registry=${accountRegistry} paymaster=${paymaster} accountFactory=${accountFactory} ` +
      `resolverProofVerifier=${resolverProofVerifier} depositFeeStore=${depositFeeStore} ` +
      `sipaFactory=${sipaFactory} zkTranscriptLib=${zkTranscriptLib} sanctionsList=${sanctionsList}`,
  );

  if (verify) {
    await verifyEnvContracts(state, profile);
  }
}

/**
 * Source verification of the env contracts on the explorer with explicit constructor args. The two
 * library-linked contracts (AccountRegistry → SIPAFactory, resolver verifier → ZKTranscriptLib) get the
 * library address — persisted at deploy time — passed via `--libraries`. `--guess-constructor-args`
 * is avoided: its strict local bytecode match rejects the link-patched code.
 */
async function verifyEnvContracts(state: EnvState, profile: EnvProfile): Promise<void> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no env contracts recorded to verify — run 01-contracts first.');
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
    console.error('No Etherscan API key (secret oxide/<env>/etherscan-api-key) — skipping verification.');
    return;
  }

  const forgeEnv: NodeJS.ProcessEnv = { ...process.env, L1_RPC_URL: l1RpcUrl, ETHERSCAN_API_KEY: etherscanKey };
  const threeAddr = (a: Address, b: Address, c: Address): Hex =>
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [a, b, c]);
  const domainOwner = privateKeyToAccount(domainOwnerKey as Hex).address;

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
  if (contracts.sipaFactory && contracts.sanctionsList) {
    forgeVerify(forgeEnv, chainId, contracts.sipaFactory, SIPA_FACTORY);
    forgeVerify(forgeEnv, chainId, contracts.accountRegistry, 'src/periphery/AccountRegistry.sol:AccountRegistry', {
      ctorArgs: threeAddr(contracts.resolverProofVerifier as Address, domainOwner, contracts.sanctionsList as Address),
      library: `${SIPA_FACTORY}:${contracts.sipaFactory}`,
    });
  }
  if (contracts.zkTranscriptLib) {
    forgeVerify(forgeEnv, chainId, contracts.zkTranscriptLib, ZK_TRANSCRIPT_LIB);
    forgeVerify(forgeEnv, chainId, contracts.resolverProofVerifier, 'src/generated/ResolverVerifier.sol:HonkVerifier', {
      library: `${ZK_TRANSCRIPT_LIB}:${contracts.zkTranscriptLib}`,
    });
  }
  if (!contracts.sipaFactory || !contracts.zkTranscriptLib || !contracts.sanctionsList) {
    console.error(
      '  NOTE: linked-library or sanctions-list addresses not recorded for this env — re-deploy 01-contracts (or ' +
        'backfill shared/sipa-factory + shared/zk-transcript-lib + shared/sanctions-list) to verify the ' +
        'AccountRegistry + resolver verifier.',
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
