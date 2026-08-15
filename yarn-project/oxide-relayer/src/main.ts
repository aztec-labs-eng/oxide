import { type AztecNode, createAztecNodeClient } from '@aztec/aztec.js/node';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import type { ViemPublicClient } from '@aztec/ethereum/types';
import { sleep } from '@aztec/foundation/sleep';

import { ChainlinkPriceOracle, type QueuedL1TxUtils, createQueuedL1TxUtils } from '@atlatl/atlatl-js';

import type { RelayerMode, RunConfig } from './cli/config.js';
import {
  type DeploymentEnvManifestPublicConfig,
  resolveDeploymentEnvManifest,
} from './config/deployment_env_manifest.js';
import { resolveSubsidyManager } from './config/subsidy_managers.js';
import { DepositRelayer } from './deposits/deposit_relayer.js';
import { getL1PublicClient } from './deposits/l1_utils.js';
import { FpcFunderCaller } from './fpc_funding/fpc_funder_caller.js';
import { L1OperationRelayer } from './l1_operations/l1_operation_relayer.js';
import { RELAYER_V1_L1_TX_UTILS_CONFIG } from './l1_tx_utils_config.js';
import { startEarlyProofStarter } from './prover/start_early_proof_starter.js';
import { resolveRevertProtectedRpc } from './revert_protected_rpc.js';
import { loadSigner } from './signers/index.js';
import { openSqliteStateStore } from './state/sqlite_store.js';
import type { RelayerDeployment, StateStore } from './state/types.js';
import { startWithdrawalProcessor } from './withdrawals/index.js';

/**
 * Bootstrap the long-running relayer process.
 */
export interface RunRelayerOptions {
  shutdownSignal?: AbortSignal;
}

export async function runRelayer(runConfig: RunConfig, opts: RunRelayerOptions = {}): Promise<void> {
  const manifest = await resolveDeploymentEnvManifest({
    deploymentEnvManifestUrl: runConfig.deploymentEnvManifestUrl,
    version: runConfig.version,
  });
  const config = withResolvedSubsidyManagers(runConfig, manifest.publicConfig);

  const node = createAztecNodeClient(config.aztecNodeUrl);
  const { publicClient, chainId } = await getL1PublicClient(config.l1RpcUrl, node);
  const deployment = relayerDeploymentFromConfig(manifest.publicConfig, chainId, config.modes);
  const state = await openSqliteStateStore(config.state.sqlitePath, deployment);
  try {
    const signer = config.disableSubmission ? undefined : await loadSigner(config.signer);
    // Mainnet submission requires a known revert-protecting private relay; the configured drop window is
    // applied to the relay URL and the tx timeouts follow it. Read-only relayers never broadcast and skip
    // the check.
    const revertProtectedRpc = signer
      ? resolveRevertProtectedRpc(config.l1RpcUrl, chainId, config.flashbotsBlockRange)
      : undefined;
    const l1TxUtils = signer
      ? createQueuedL1TxUtils(
          createExtendedL1Client([revertProtectedRpc?.l1RpcUrl ?? config.l1RpcUrl], signer.account, publicClient.chain),
          {
            ...RELAYER_V1_L1_TX_UTILS_CONFIG,
            ...(revertProtectedRpc && {
              txTimeoutMs: revertProtectedRpc.txTimeoutMs,
              stallTimeMs: revertProtectedRpc.stallTimeMs,
            }),
          },
        )
      : undefined;
    if (l1TxUtils && revertProtectedRpc) {
      // A restart loses sight of txs in the relay's private mempool: they do not show in the pending nonce
      // until the relay includes or drops them. Wait one full drop window so every pre-restart tx is terminal
      // before the first new send; each poll loop then re-reads its outcome from the chain.
      console.log(`waiting ${revertProtectedRpc.txTimeoutMs}ms for pre-restart L1 txs to become terminal`);
      await sleep(revertProtectedRpc.txTimeoutMs);
    }
    const priceOracle = new ChainlinkPriceOracle(l1TxUtils?.client ?? publicClient, { chainId });
    console.log(
      [
        `oxide-relayer starting version=${manifest.selectedVersion}`,
        `modes=${config.modes.join(',')}`,
        `portal=${manifest.publicConfig.portal}`,
        `rollupVersion=${manifest.publicConfig.rollupVersion}`,
        `aztecNodeUrl=${config.aztecNodeUrl}`,
        `proverNodeUrl=${config.proverNodeUrl ? '(configured)' : '(none)'}`,
        `enclaveUrl=${manifest.publicConfig.enclaveUrl || '(none)'}`,
        `state=${config.state.sqlitePath}`,
        signer ? `signer=${signer.backend}:${signer.address}` : 'signer=disabled',
        `submission=${config.disableSubmission ? 'disabled' : 'enabled'}`,
        `priceFeed=${priceOracle.feed.toString()}`,
      ].join(' '),
    );

    if (config.disableSubmission) {
      console.log('submission kill switch is active; relayer will not sign or broadcast L1 transactions.');
    }

    const deposits = config.modes.includes('deposits')
      ? await startDepositRelayer(
          config,
          manifest.publicConfig,
          state,
          node,
          publicClient,
          chainId,
          l1TxUtils,
          priceOracle,
        )
      : undefined;

    const l1Operations = config.modes.includes('l1-operations')
      ? startL1OperationRelayer(config, manifest.publicConfig, state, node, l1TxUtils, priceOracle)
      : undefined;

    const withdrawals =
      config.modes.includes('withdrawals') && !config.disableSubmission && l1TxUtils
        ? await startWithdrawalProcessor(config, manifest.publicConfig, state, l1TxUtils, node, priceOracle)
        : undefined;
    if (config.modes.includes('withdrawals') && config.disableSubmission) {
      console.log('withdrawals mode is enabled but submission is disabled; withdrawal processor will not start.');
    }

    const earlyProofs =
      config.modes.includes('withdrawals') && !config.disableSubmission && l1TxUtils && config.proverNodeUrl
        ? await startEarlyProofStarter(config, manifest.publicConfig, l1TxUtils, priceOracle)
        : undefined;
    if (config.modes.includes('withdrawals') && !config.disableSubmission && !config.proverNodeUrl) {
      console.log('early withdrawal proofs disabled; no prover node URL configured.');
    }

    const fpcFunding =
      config.modes.includes('fpc-funding') && !config.disableSubmission && l1TxUtils
        ? startFpcFunderCaller(config, manifest.publicConfig, l1TxUtils, priceOracle)
        : undefined;
    if (config.modes.includes('fpc-funding') && config.disableSubmission) {
      console.log('fpc-funding mode is enabled but submission is disabled; FPC funder caller will not start.');
    }

    await waitForShutdown(opts.shutdownSignal);
    await Promise.all([
      deposits?.stop(),
      l1Operations?.stop(),
      withdrawals?.stop(),
      earlyProofs?.stop(),
      fpcFunding?.stop(),
    ]);
  } finally {
    await state.close();
  }
}

/**
 * Fill in subsidy-manager addresses the CLI/`OXIDE_RELAYER_*` env didn't set from the deployment env manifest's
 * published defaults. Only resolves (and requires) the withdrawal manager when withdrawals mode is active
 * and submission isn't disabled, matching `depositSubmission`'s existing deposits-mode gating.
 */
function withResolvedSubsidyManagers(config: RunConfig, publicConfig: DeploymentEnvManifestPublicConfig): RunConfig {
  const depositSubmission = config.depositSubmission && {
    ...config.depositSubmission,
    depositSubsidyManager: resolveSubsidyManager({
      cliValue: config.depositSubmission.depositSubsidyManager,
      manifestValue: publicConfig.depositSubsidyManager,
      flag: '--deposit-subsidy-manager',
      envVar: 'OXIDE_RELAYER_DEPOSIT_SUBSIDY_MANAGER',
    }),
  };
  const withdrawalSubsidyManager =
    config.modes.includes('withdrawals') && !config.disableSubmission
      ? resolveSubsidyManager({
          cliValue: config.withdrawalSubsidyManager,
          manifestValue: publicConfig.withdrawalSubsidyManager,
          flag: '--withdrawal-subsidy-manager',
          envVar: 'OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER',
        })
      : config.withdrawalSubsidyManager;
  return { ...config, depositSubmission, withdrawalSubsidyManager };
}

function relayerDeploymentFromConfig(
  publicConfig: DeploymentEnvManifestPublicConfig,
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
  publicConfig: DeploymentEnvManifestPublicConfig,
  state: StateStore,
  node: AztecNode,
  publicClient: ViemPublicClient,
  chainId: bigint,
  l1TxUtils: QueuedL1TxUtils | undefined,
  priceOracle: ChainlinkPriceOracle,
): Promise<DepositRelayer> {
  const registry = publicConfig.registry;
  const sipaBroadcaster = publicConfig.sipaBroadcaster;

  const depositRelayer = await DepositRelayer.create({
    node,
    publicClient,
    l1TxUtils,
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
    sanctionsScreening: config.sanctionsScreening,
    pollIntervalMs: config.depositPollIntervalMs,
  });
  depositRelayer.start();
  return depositRelayer;
}

/** Build the L1 operation clients, start the poll loop, and return the relayer handle. */
function startL1OperationRelayer(
  config: RunConfig,
  publicConfig: DeploymentEnvManifestPublicConfig,
  state: StateStore,
  node: AztecNode,
  l1TxUtils: QueuedL1TxUtils | undefined,
  priceOracle: ChainlinkPriceOracle,
): L1OperationRelayer {
  const relayer = L1OperationRelayer.create({
    node,
    store: state,
    sipaBroadcaster: publicConfig.sipaBroadcaster,
    rollupVersion: publicConfig.rollupVersion,
    l1OperationsSubmission: config.l1OperationsSubmission,
    executor: publicConfig.operationExecutor,
    l1TxUtils,
    priceOracle,
    allowUnprofitable: config.allowUnprofitable,
    pollIntervalMs: config.l1OperationsPollIntervalMs,
  });
  relayer.start();
  return relayer;
}

function startFpcFunderCaller(
  config: RunConfig,
  publicConfig: DeploymentEnvManifestPublicConfig,
  l1TxUtils: QueuedL1TxUtils,
  priceOracle: ChainlinkPriceOracle,
): FpcFunderCaller {
  const caller = FpcFunderCaller.create({
    fpcFunder: publicConfig.fpcFunder,
    executor: publicConfig.operationExecutor,
    l1TxUtils,
    priceOracle,
    allowUnprofitable: config.allowUnprofitable,
    pollIntervalMs: config.fpcFundingPollIntervalMs,
  });
  caller.start();
  return caller;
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
