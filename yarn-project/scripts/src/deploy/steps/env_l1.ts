import { createEthereumChain } from '@aztec/ethereum/chain';

import {
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
  deployContract,
  deployOxideAccountFactory,
  deployOxidePaymaster,
  deployRegistry,
  deployResolverVerifier,
} from '@oxide/l1-contracts';

import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../../lib/aws_env.js';
import { runAsScript } from '../../lib/entrypoint.js';
import { CANONICAL_ENTRY_POINT_V08, EnvState } from '../../lib/env_state.js';
import type { StepOpts } from '../cli_args.js';

/**
 * The env-level L1 contracts step. Deploys the version-independent tuple — resolver-proof verifier,
 * Registry, OxidePaymaster, OxideAccountFactory, DepositFeeStore — in pure viem and records their
 * addresses under `/oxide/<env>/shared/*`. The Pool/SubsidyManager/refund-verifier/TEEPortal tuple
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
  if (!isAwsEnv(env)) {
    throw new Error(`env-contracts: requires an AWS env (dev/staging), got --env ${env}.`);
  }
  const state = EnvState.forEnv(env);

  if (!force && (await state.hasContracts())) {
    console.log('Env contracts already deployed (use --force to redeploy):', await state.getContracts());
    return;
  }

  const entryPoint = (parseStringFlag(process.argv, 'entry-point') ?? CANONICAL_ENTRY_POINT_V08) as Address;

  const [chainId, l1RpcUrl, deployerKey, domainOwnerKey, paymasterSignerKey, recordOwnerKey] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.deployerKey(),
    state.domainOwnerKey(),
    state.paymasterSignerKey(),
    state.resolverRecordOwnerKey(),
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
  // sponsorships; recordOwner owns both the resolver record and the DepositFeeStore it points at.
  const domainOwner = privateKeyToAccount(domainOwnerKey as Hex).address;
  const paymasterSigner = privateKeyToAccount(paymasterSignerKey as Hex).address;
  const recordOwner = privateKeyToAccount(recordOwnerKey as Hex).address;

  console.error(`Deploying env contracts on chain ${chainId} as ${deployer.address} (entryPoint=${entryPoint})`);

  const resolverProofVerifier = await deployResolverVerifier(wallet, publicClient);
  const registry = await deployRegistry(wallet, publicClient, resolverProofVerifier, domainOwner);
  const paymaster = await deployOxidePaymaster(wallet, publicClient, entryPoint, paymasterSigner);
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
  });

  console.error(
    `\nEnv contracts deployed: registry=${registry} paymaster=${paymaster} accountFactory=${accountFactory} ` +
      `resolverProofVerifier=${resolverProofVerifier} depositFeeStore=${depositFeeStore}`,
  );
}

runAsScript(import.meta.url, run);
