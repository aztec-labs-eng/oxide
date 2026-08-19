import { type AztecNode, createAztecNodeClient } from '@aztec/aztec.js/node';
import type { ViemPublicClient } from '@aztec/ethereum/types';
import { createLogger } from '@aztec/foundation/log';
import { tryStop } from '@aztec/stdlib/interfaces/server';

import type { OxideTippedWithdrawalProcessor } from '@oxide/atlatl-oxide/index.js';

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
import { assertNotFlashbots } from './l1_submission_rpc.js';
import { startEarlyProofStarter } from './prover/start_early_proof_starter.js';
import { startProverClaimCollector } from './prover/start_prover_claim_collector.js';
import { createRelayerSubmission } from './relayer_submission.js';
import { type LoadedSigner, loadSigner } from './signers/index.js';
import { statePathForPortal } from './state/path.js';
import { type SqliteStateStore, openSqliteStateStore } from './state/sqlite_store.js';
import type { RelayerDeployment, StateStore } from './state/types.js';
import { startWithdrawalProcessor } from './withdrawals/index.js';

const log = createLogger('oxide-relayer');

export interface RunRelayerOptions {
  shutdownSignal?: AbortSignal;
}

interface HistoricalWithdrawal {
  portal: string;
  state: SqliteStateStore;
  withdrawals: OxideTippedWithdrawalProcessor;
}

/**
 * Start the current deployment and every historical withdrawal deployment.
 * The manifest is read only at startup. Operators have to restart the relayer after a new version is published.
 */
export async function runRelayer(runConfig: RunConfig, opts: RunRelayerOptions = {}): Promise<void> {
  assertNotFlashbots(runConfig.readL1RpcUrl);

  const manifest = await resolveDeploymentEnvManifest({
    deploymentEnvManifestUrl: runConfig.deploymentEnvManifestUrl,
    version: runConfig.version,
  });
  const config = withResolvedSubsidyManagers(runConfig, manifest.current);
  const historicalConfigs =
    config.modes.includes('withdrawals') && !config.disableSubmission
      ? manifest.history.map(publicConfig => ({
          publicConfig,
          config: historicalWithdrawalConfig(config, publicConfig),
        }))
      : [];
  const deploymentCount = 1 + historicalConfigs.length;
  const currentStatePath = statePathForPortal(config.state.sqlitePath, manifest.current.portal, deploymentCount);
  const histories = historicalConfigs.map(history => ({
    ...history,
    statePath: statePathForPortal(config.state.sqlitePath, history.publicConfig.portal, deploymentCount),
  }));

  const node = createAztecNodeClient(config.aztecNodeUrl);
  const { publicClient, chainId } = await getL1PublicClient(config.readL1RpcUrl, node);

  let signer: LoadedSigner | undefined;
  let l1TxUtils: QueuedL1TxUtils | undefined;
  let submissionHost: string | undefined;
  if (!config.disableSubmission) {
    signer = await loadSigner(config.signer);
    const submission = createRelayerSubmission({
      chainId,
      flashbotsBlockRange: config.flashbotsBlockRange,
      readL1RpcUrl: config.readL1RpcUrl,
      account: signer.account,
      chain: publicClient.chain,
    });
    submissionHost = submission.submissionHost;
    l1TxUtils = createQueuedL1TxUtils(submission.client, submission.txUtilsConfig);
  }

  const priceOracle = new ChainlinkPriceOracle(publicClient, { chainId });
  const currentState = await openSqliteStateStore(
    currentStatePath,
    relayerDeploymentFromConfig(manifest.current, chainId, config.modes),
  );

  let deposits: DepositRelayer | undefined;
  let l1Operations: L1OperationRelayer | undefined;
  let withdrawals: OxideTippedWithdrawalProcessor | undefined;
  let earlyProofs: Awaited<ReturnType<typeof startEarlyProofStarter>> | undefined;
  let proverClaims: Awaited<ReturnType<typeof startProverClaimCollector>> | undefined;
  let fpcFunding: FpcFunderCaller | undefined;
  const historicalWithdrawals: HistoricalWithdrawal[] = [];

  log.info('Starting Oxide relayer', {
    version: manifest.selectedVersion,
    modes: config.modes,
    deployments: deploymentCount,
    historicalWithdrawals: historicalConfigs.length,
    l1ReadRpc: rpcHost(config.readL1RpcUrl),
    l1SubmissionRpc: submissionHost ?? '(none)',
    currentPortal: manifest.current.portal.toString(),
    rollupVersion: manifest.current.rollupVersion.toString(),
    aztecNodeUrl: config.aztecNodeUrl,
    proverNodeConfigured: Boolean(config.proverNodeUrl),
    state: config.state.sqlitePath,
    signer: signer ? `${signer.backend}:${signer.address}` : 'disabled',
    submission: config.disableSubmission ? 'disabled' : 'enabled',
    priceFeed: priceOracle.feed.toString(),
  });

  try {
    if (config.disableSubmission) {
      log.warn('Submission kill switch is active; the relayer will not sign or broadcast L1 transactions');
    }

    if (config.modes.includes('deposits')) {
      deposits = await startDepositRelayer(
        config,
        manifest.current,
        currentState,
        node,
        publicClient,
        chainId,
        l1TxUtils,
        priceOracle,
      );
    }

    if (config.modes.includes('l1-operations')) {
      l1Operations = startL1OperationRelayer(config, manifest.current, currentState, node, l1TxUtils, priceOracle);
    }

    if (config.modes.includes('withdrawals') && !config.disableSubmission && l1TxUtils) {
      withdrawals = await startWithdrawalProcessor(
        config,
        manifest.current,
        currentState,
        l1TxUtils,
        node,
        priceOracle,
      );
    }

    if (config.modes.includes('epoch-proofs') && !config.disableSubmission && l1TxUtils && config.proverNodeUrl) {
      earlyProofs = await startEarlyProofStarter(config, manifest.current, l1TxUtils, priceOracle);
    }

    if (config.modes.includes('epoch-proofs') && !config.disableSubmission && l1TxUtils) {
      proverClaims = await startProverClaimCollector(config, manifest.current, l1TxUtils, priceOracle);
    }
    if (config.modes.includes('epoch-proofs') && config.disableSubmission) {
      log.info('Epoch proofs are disabled because submission is disabled');
    }
    if (config.proverNodeUrl && !config.modes.includes('epoch-proofs')) {
      log.info('Early epoch proofs are disabled because epoch-proofs mode is not enabled');
    }

    if (config.modes.includes('fpc-funding') && !config.disableSubmission && l1TxUtils) {
      fpcFunding = startFpcFunderCaller(config, manifest.current, l1TxUtils, priceOracle);
    }

    log.info('Started current Oxide deployment', {
      portal: manifest.current.portal.toString(),
      l2Token: manifest.current.l2Token.toString(),
      modes: config.modes,
      state: currentStatePath,
    });

    for (const history of histories) {
      if (!l1TxUtils) {
        throw new Error('Historical withdrawals require L1 submission to be enabled.');
      }
      const state = await openSqliteStateStore(
        history.statePath,
        relayerDeploymentFromConfig(history.publicConfig, chainId, ['withdrawals']),
      );
      try {
        const historicalProcessor = await startWithdrawalProcessor(
          history.config,
          history.publicConfig,
          state,
          l1TxUtils,
          node,
          priceOracle,
        );
        historicalWithdrawals.push({
          portal: history.publicConfig.portal.toString(),
          state,
          withdrawals: historicalProcessor,
        });
      } catch (err) {
        await state.close();
        throw err;
      }
      log.info('Started historical Oxide withdrawals', {
        portal: history.publicConfig.portal.toString(),
        l2Token: history.publicConfig.l2Token.toString(),
        state: history.statePath,
      });
    }

    await waitForShutdown(opts.shutdownSignal);
  } finally {
    log.info('Stopping Oxide relayer');

    await tryStop(fpcFunding, log);
    await tryStop(proverClaims, log);
    await tryStop(earlyProofs, log);
    await tryStop(withdrawals, log);
    await tryStop(l1Operations, log);
    await tryStop(deposits, log);
    for (const history of historicalWithdrawals) {
      await tryStop(history.withdrawals, log);
    }

    for (const history of historicalWithdrawals) {
      try {
        await history.state.close();
      } catch (err) {
        log.error(`Error closing state for historical portal ${history.portal}: ${err}`);
      }
    }
    try {
      await currentState.close();
    } catch (err) {
      log.error(`Error closing state for current portal ${manifest.current.portal}: ${err}`);
    }

    log.info('Stopped Oxide relayer');
  }
}

function historicalWithdrawalConfig(config: RunConfig, publicConfig: DeploymentEnvManifestPublicConfig): RunConfig {
  return withResolvedSubsidyManagers(
    {
      ...config,
      modes: ['withdrawals'],
      depositSubmission: undefined,
      withdrawalSubsidyManager: undefined,
      withdrawalStartCheckpoint: undefined,
    },
    publicConfig,
  );
}

/** Resolve deployment-specific subsidy managers for the enabled modes. */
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
  const needsWithdrawalSubsidyManager =
    (config.modes.includes('withdrawals') || config.modes.includes('epoch-proofs')) && !config.disableSubmission;
  const withdrawalSubsidyManager = needsWithdrawalSubsidyManager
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
  const depositRelayer = await DepositRelayer.create({
    node,
    publicClient,
    l1TxUtils,
    store: state,
    registry: publicConfig.registry,
    sipaBroadcaster: publicConfig.sipaBroadcaster,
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

/** The hostname of an L1 RPC URL, for logs that must not leak the provider API key the URL embeds. */
function rpcHost(url: string): string {
  return new URL(url).hostname;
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
