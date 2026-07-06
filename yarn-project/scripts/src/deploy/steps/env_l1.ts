import { createEthereumChain } from '@aztec/ethereum/chain';

import {
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
  deployContract,
  deployOxideAccountFactory,
  deployOxidePaymaster,
  deployRegistryAndSIPAFactory,
  deployResolverVerifierAndZkTranscriptLib,
} from '@oxide/l1-contracts';

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Address, type Hex, createPublicClient, createWalletClient, encodeAbiParameters, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../../lib/aws_env.js';
import { runAsScript } from '../../lib/entrypoint.js';
import { CANONICAL_ENTRY_POINT_V08, EnvState } from '../../lib/env_state.js';
import type { StepOpts } from '../cli_args.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const L1_DIR = path.join(REPO_ROOT, 'l1-contracts');

/**
 * The env-level L1 contracts step. Deploys the version-independent tuple — resolver-proof verifier,
 * Registry, OxidePaymaster, OxideAccountFactory, DepositFeeStore — in pure viem and records their
 * addresses under `/oxide/<env>/shared/*`. The Pool/SubsidyManager/refund-verifier/OxidePortal tuple
 * is version-scoped and deployed by the per-version `01-l1` step, not here.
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
  if (!isAwsEnv(env)) {
    throw new Error(`env-contracts: requires an AWS env (dev/staging), got --env ${env}.`);
  }
  const state = EnvState.forEnv(env);

  if (!force && (await state.hasContracts())) {
    console.log('Env contracts already deployed (use --force to redeploy):', await state.getContracts());
    if (verify) {
      await verifyEnvContracts(state);
    }
    return;
  }

  const entryPoint = (parseStringFlag(process.argv, 'entry-point') ?? CANONICAL_ENTRY_POINT_V08) as Address;

  const [chainId, l1RpcUrl, deployerKey, domainOwnerKey, paymasterSignerKey, recordOwnerKey, bundlerKey] =
    await Promise.all([
      state.chainId(),
      state.l1RpcUrl(),
      state.deployerKey(),
      state.domainOwnerKey(),
      state.paymasterSignerKey(),
      state.resolverRecordOwnerKey(),
      state.bundlerKey(),
    ]);

  const chain = createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo;
  const deployer = privateKeyToAccount(deployerKey as Hex);
  const publicClient = createPublicClient({ chain, transport: http(l1RpcUrl), ccipRead: false });
  const wallet = createWalletClient({ account: deployer, chain, transport: http(l1RpcUrl) });

  // EntryPoint is pinned; the env's chain must already host it.
  const code = await publicClient.getCode({ address: entryPoint });
  if (!code || code === '0x') {
    throw new Error(
      `EntryPoint ${entryPoint} has no code on chain ${chainId} — pin a chain hosting the v0.8 EntryPoint.`,
    );
  }

  const balance = await publicClient.getBalance({ address: deployer.address });
  if (balance === 0n) {
    throw new Error(`env deployer ${deployer.address} has zero balance on chain ${chainId}. Fund it.`);
  }

  // Addresses the immutables bind to. domainOwner signs Registry NameClaims; paymasterSigner signs
  // sponsorships and bundler is the paymaster's authorized bundler; recordOwner owns both the resolver
  // record and the DepositFeeStore it points at.
  const domainOwner = privateKeyToAccount(domainOwnerKey as Hex).address;
  const paymasterSigner = privateKeyToAccount(paymasterSignerKey as Hex).address;
  const bundler = privateKeyToAccount(bundlerKey as Hex).address;
  const recordOwner = privateKeyToAccount(recordOwnerKey as Hex).address;

  console.error(`Deploying env contracts on chain ${chainId} as ${deployer.address} (entryPoint=${entryPoint})`);

  const { verifier: resolverProofVerifier, zkTranscriptLib } = await deployResolverVerifierAndZkTranscriptLib(
    wallet,
    publicClient,
  );
  const { registry, sipaFactory } = await deployRegistryAndSIPAFactory(
    wallet,
    publicClient,
    resolverProofVerifier,
    domainOwner,
  );
  const paymaster = await deployOxidePaymaster(wallet, publicClient, entryPoint, paymasterSigner, bundler);
  const accountFactory = await deployOxideAccountFactory(wallet, publicClient);
  const depositFeeStore = await deployContract(wallet, publicClient, DepositFeeStoreAbi, DepositFeeStoreBytecode, [
    recordOwner,
  ]);

  await state.writeContracts({
    registry,
    paymaster,
    accountFactory,
    resolverProofVerifier,
    depositFeeStore,
    entryPoint,
    sipaFactory,
    zkTranscriptLib,
  });

  console.error(
    `\nEnv contracts deployed: registry=${registry} paymaster=${paymaster} accountFactory=${accountFactory} ` +
      `resolverProofVerifier=${resolverProofVerifier} depositFeeStore=${depositFeeStore} ` +
      `sipaFactory=${sipaFactory} zkTranscriptLib=${zkTranscriptLib}`,
  );

  if (verify) {
    await verifyEnvContracts(state);
  }
}

/**
 * Source verification of the env contracts on the explorer with explicit constructor args. The two
 * library-linked contracts (Registry → SIPAFactory, resolver verifier → ZKTranscriptLib) get the
 * library address — persisted at deploy time — passed via `--libraries`. `--guess-constructor-args`
 * is avoided: its strict local bytecode match rejects the link-patched code.
 */
async function verifyEnvContracts(state: EnvState): Promise<void> {
  const contracts = await state.getContracts();
  if (!contracts) {
    throw new Error('no env contracts recorded to verify — run 01-contracts first.');
  }
  const [chainId, l1RpcUrl, etherscanKey, domainOwnerKey, paymasterSignerKey, recordOwnerKey, bundlerKey] =
    await Promise.all([
      state.chainId(),
      state.l1RpcUrl(),
      state.etherscanApiKey(),
      state.domainOwnerKey(),
      state.paymasterSignerKey(),
      state.resolverRecordOwnerKey(),
      state.bundlerKey(),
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
  const oneAddr = (a: Address): Hex => encodeAbiParameters([{ type: 'address' }], [a]);
  const twoAddr = (a: Address, b: Address): Hex =>
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [a, b]);
  const threeAddr = (a: Address, b: Address, c: Address): Hex =>
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [a, b, c]);
  const domainOwner = privateKeyToAccount(domainOwnerKey as Hex).address;
  const paymasterSigner = privateKeyToAccount(paymasterSignerKey as Hex).address;
  const bundler = privateKeyToAccount(bundlerKey as Hex).address;
  const recordOwner = privateKeyToAccount(recordOwnerKey as Hex).address;

  const SIPA_FACTORY = 'src/periphery/SIPAFactory.sol:SIPAFactory';
  const ZK_TRANSCRIPT_LIB = 'src/generated/ResolverVerifier.sol:ZKTranscriptLib';

  console.error('== Verify env contracts on the explorer (best-effort; re-run with --verify to retry) ==');

  // Plain (un-linked) contracts: explicit constructor args, no libraries.
  forgeVerify(forgeEnv, chainId, contracts.paymaster, 'src/periphery/OxidePaymaster.sol:OxidePaymaster', {
    ctorArgs: threeAddr(contracts.entryPoint as Address, paymasterSigner, bundler),
  });
  forgeVerify(forgeEnv, chainId, contracts.accountFactory, 'src/periphery/OxideAccountFactory.sol:OxideAccountFactory');
  forgeVerify(forgeEnv, chainId, contracts.depositFeeStore, 'src/periphery/DepositFeeStore.sol:DepositFeeStore', {
    ctorArgs: oneAddr(recordOwner),
  });

  // Library-linked contracts: verify the library, then the contract with the persisted --libraries.
  if (contracts.sipaFactory) {
    forgeVerify(forgeEnv, chainId, contracts.sipaFactory, SIPA_FACTORY);
    forgeVerify(forgeEnv, chainId, contracts.registry, 'src/periphery/Registry.sol:Registry', {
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
      '  NOTE: linked-library addresses not recorded for this env — re-deploy 01-contracts (or backfill ' +
        'shared/sipa-factory + shared/zk-transcript-lib) to verify the Registry + resolver verifier.',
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
