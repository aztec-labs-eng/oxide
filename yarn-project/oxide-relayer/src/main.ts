import { type AztecNode, createAztecNodeClient } from '@aztec/aztec.js/node';
import type { IL1TxStore } from '@aztec/ethereum/l1-tx-utils';
import type { ViemPublicClient } from '@aztec/ethereum/types';

import { type QueuedL1TxUtils, createQueuedL1TxUtils } from '@atlatl/atlatl-js';

import type { RelayerMode, RunConfig } from './cli/config.js';
import { type EnvRegistryPublicConfig, resolveEnvRegistry } from './config/env_registry.js';
import { resolveSubsidyManager } from './config/subsidy_managers.js';
import { DepositRelayer } from './deposits/deposit_relayer.js';
import { getL1PublicClient } from './deposits/l1_utils.js';
import { createRelayerL1Client } from './flashbots_protect.js';
import { L1OperationRelayer } from './l1_operations/l1_operation_relayer.js';
import { deriveRelayerL1TxUtilsConfig } from './l1_tx_utils_config.js';
import { assertProfitGateSupported, createPriceOracle } from './price_oracle.js';
import { startEarlyProofPublisher } from './prover/early_submit.js';
import { loadSigner } from './signers/index.js';
import { openSqliteStateStore } from './state/sqlite_store.js';
import type { RelayerDeployment, StateStore } from './state/types.js';
import { startWithdrawals } from './withdrawals/index.js';

/**
 * Bootstrap the long-running relayer process.
 */
export interface RunRelayerOptions {
  shutdownSignal?: AbortSignal;
}

export async function runRelayer(runConfig: RunConfig, opts: RunRelayerOptions = {}): Promise<void> {
  const registry = await resolveEnvRegistry({
    envRegistryUrl: runConfig.envRegistryUrl,
    version: runConfig.version,
  });
  const config = withResolvedSubsidyManagers(runConfig, registry.publicConfig);

  const node = createAztecNodeClient(config.aztecNodeUrl);
  const { publicClient, chainId } = await getL1PublicClient(config.l1RpcUrl, node);
  const deployment = relayerDeploymentFromConfig(registry.publicConfig, chainId, config.modes);
  const state = await openSqliteStateStore(config.state.sqlitePath, deployment);
  try {
    const signer = config.disableSubmission ? undefined : await loadSigner(config.signer);
    const l1TxStore: IL1TxStore | undefined = signer ? state : undefined;
    const l1TxUtils = signer
      ? createQueuedL1TxUtils(
          createRelayerL1Client(config.l1RpcUrl, config.l1SubmissionRpcUrl, signer.account, publicClient.chain),
          l1TxStore,
          deriveRelayerL1TxUtilsConfig(config),
        )
      : undefined;
    if (l1TxUtils) {
      await l1TxUtils.loadStateAndResumeMonitoring();
    }
    console.log(
      [
        `oxide-relayer starting version=${registry.selectedVersion}`,
        `modes=${config.modes.join(',')}`,
        `portal=${registry.publicConfig.portal}`,
        `rollupVersion=${registry.publicConfig.rollupVersion}`,
        `aztecNodeUrl=${config.aztecNodeUrl}`,
        `proverNodeUrl=${config.proverNodeUrl ? '(configured)' : '(none)'}`,
        `enclaveUrl=${registry.publicConfig.enclaveUrl || '(none)'}`,
        `state=${config.state.sqlitePath}`,
        signer ? `signer=${signer.backend}:${signer.address}` : 'signer=disabled',
        `submission=${config.disableSubmission ? 'disabled' : 'enabled'}`,
        `l1Submission=${config.l1SubmissionRpcUrl ? '(flashbots protect)' : '(l1-rpc)'}`,
      ].join(' '),
    );

    if (config.disableSubmission) {
      console.log('submission kill switch is active; relayer will not sign or broadcast L1 transactions.');
    }

    const deposits = config.modes.includes('deposits')
      ? await startDepositRelayer(
          config,
          registry.publicConfig,
          state,
          node,
          publicClient,
          chainId,
          l1TxUtils,
          l1TxStore,
        )
      : undefined;

    const l1Operations = config.modes.includes('l1-operations')
      ? startL1OperationRelayer(config, registry.publicConfig, state, node, publicClient, l1TxUtils, l1TxStore)
      : undefined;

    const withdrawals =
      config.modes.includes('withdrawals') && !config.disableSubmission && l1TxUtils
        ? await startWithdrawals(config, registry.publicConfig, state, l1TxUtils, node)
        : undefined;
    if (config.modes.includes('withdrawals') && config.disableSubmission) {
      console.log('withdrawals mode is enabled but submission is disabled; withdrawal processor will not start.');
    }

    const earlyProofs =
      config.modes.includes('withdrawals') && !config.disableSubmission && l1TxUtils && config.proverNodeUrl
        ? await startEarlyProofPublisher(config, registry.publicConfig, l1TxUtils)
        : undefined;
    if (config.modes.includes('withdrawals') && !config.disableSubmission && !config.proverNodeUrl) {
      console.log('early withdrawal proofs disabled; no prover node URL configured.');
    }

    await waitForShutdown(opts.shutdownSignal);
    await Promise.all([deposits?.stop(), l1Operations?.stop(), withdrawals?.stop(), earlyProofs?.stop()]);
  } finally {
    await state.close();
  }
}

/**
 * Fill in subsidy-manager addresses the CLI/`OXIDE_RELAYER_*` env didn't set from the env registry's
 * published defaults. Only resolves (and requires) the withdrawal manager when withdrawals mode is active
 * and submission isn't disabled, matching `depositSubmission`'s existing deposits-mode gating.
 */
function withResolvedSubsidyManagers(config: RunConfig, publicConfig: EnvRegistryPublicConfig): RunConfig {
  const depositSubmission = config.depositSubmission && {
    ...config.depositSubmission,
    depositSubsidyManager: resolveSubsidyManager({
      cliValue: config.depositSubmission.depositSubsidyManager,
      registryValue: publicConfig.depositSubsidyManager,
      flag: '--deposit-subsidy-manager',
      envVar: 'OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER',
    }),
  };
  const withdrawalSubsidyManager =
    config.modes.includes('withdrawals') && !config.disableSubmission
      ? resolveSubsidyManager({
          cliValue: config.withdrawalSubsidyManager,
          registryValue: publicConfig.withdrawalSubsidyManager,
          flag: '--withdrawal-subsidy-manager',
          envVar: 'OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER',
        })
      : config.withdrawalSubsidyManager;
  return { ...config, depositSubmission, withdrawalSubsidyManager };
}

function relayerDeploymentFromConfig(
  publicConfig: EnvRegistryPublicConfig,
  chainId: bigint,
  modes: RelayerMode[],
): RelayerDeployment {
  const deployment: RelayerDeployment = {
    chainId,
    portal: publicConfig.portal.toString(),
    l2Token: publicConfig.l2Token.toString(),
    rollupVersion: publicConfig.rollupVersion,
  };
  if (modes.includes('deposits')) {
    deployment.registry = publicConfig.registry.toString();
  }
  if (modes.includes('deposits') || modes.includes('l1-operations')) {
    deployment.sipaBroadcaster = publicConfig.sipaBroadcaster.toString();
  }
  return deployment;
}

/** Build deposit-mode clients, start the deposit poll loop, and return the relayer handle. */
async function startDepositRelayer(
  config: RunConfig,
  publicConfig: EnvRegistryPublicConfig,
  state: StateStore,
  node: AztecNode,
  publicClient: ViemPublicClient,
  chainId: bigint,
  l1TxUtils: QueuedL1TxUtils | undefined,
  l1TxStore: IL1TxStore | undefined,
): Promise<DepositRelayer> {
  const registry = publicConfig.registry;
  const sipaBroadcaster = publicConfig.sipaBroadcaster;
  assertProfitGateSupported(!!config.depositSubmission, config.allowUnprofitable, 'Deposit sweep');
  const priceOracle = config.depositSubmission
    ? createPriceOracle(l1TxUtils?.client ?? publicClient, config.gasSafetyMultiplier)
    : undefined;

  const depositRelayer = await DepositRelayer.create({
    node,
    publicClient,
    l1TxUtils,
    l1TxStore,
    store: state,
    registry,
    sipaBroadcaster,
    portal: publicConfig.portal,
    rollupVersion: publicConfig.rollupVersion,
    priceOracle,
    chainId,
    resolverScope: config.resolverScope,
    resolverAllowlist: config.resolverAllowlist,
    depositSubmission: config.depositSubmission,
    allowUnprofitable: config.allowUnprofitable,
    maxFeePerGas: config.maxFeePerGas,
    sanctionsScreening: config.sanctionsScreening,
    pollIntervalMs: config.depositPollIntervalMs,
  });
  depositRelayer.start();
  return depositRelayer;
}

/** Build the L1 operation clients, start the poll loop, and return the relayer handle. */
function startL1OperationRelayer(
  config: RunConfig,
  publicConfig: EnvRegistryPublicConfig,
  state: StateStore,
  node: AztecNode,
  publicClient: ViemPublicClient,
  l1TxUtils: QueuedL1TxUtils | undefined,
  l1TxStore: IL1TxStore | undefined,
): L1OperationRelayer {
  assertProfitGateSupported(!!config.l1OperationsSubmission, config.allowUnprofitable, 'L1 operation');
  const priceOracle = config.l1OperationsSubmission
    ? createPriceOracle(l1TxUtils?.client ?? publicClient, config.gasSafetyMultiplier)
    : undefined;

  // The CLI flag overrides the version's published executor.
  const l1OperationsSubmission = config.l1OperationsSubmission
    ? {
        ...config.l1OperationsSubmission,
        executor: config.l1OperationsSubmission.executor ?? publicConfig.operationExecutor,
      }
    : undefined;

  const relayer = L1OperationRelayer.create({
    node,
    store: state,
    sipaBroadcaster: publicConfig.sipaBroadcaster,
    rollupVersion: publicConfig.rollupVersion,
    l1OperationsSubmission,
    l1TxUtils,
    l1TxStore,
    priceOracle,
    allowUnprofitable: config.allowUnprofitable,
    maxFeePerGas: config.maxFeePerGas,
    pollIntervalMs: config.l1OperationsPollIntervalMs,
  });
  relayer.start();
  return relayer;
}

function waitForShutdown(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }

  return new Promise(resolve => {
    const shutdown = (): void => {
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      signal?.removeEventListener('abort', shutdown);
      resolve();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    signal?.addEventListener('abort', shutdown, { once: true });
  });
}
