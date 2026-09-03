import type { EthAddress } from '@aztec/aztec.js/addresses';
import { type AztecNode, createAztecNodeClient } from '@aztec/aztec.js/node';
import type { ViemPublicClient } from '@aztec/ethereum/types';

import { OxidePortalContract } from '@oxide/l1-contracts';
import type { TeeSigner } from '@oxide/oxide-lib/types.js';
import { initTelemetry } from '@oxide/telemetry';
import { OfacSdnList } from '@oxide/watcher-lib/sanctions';

import {
  ChainlinkPriceOracle,
  type L1SubmissionBatcher,
  type RelayerL1TxUtils,
  createRelayerL1TxUtils,
} from '@atlatl/atlatl-js';
import { erc20Abi } from 'viem';

import type { RelayerMode, RunConfig } from './cli/config.js';
import {
  type DeploymentEnvManifestPublicConfig,
  type ResolvedManifestDeployment,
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
import { RelayerL1SubmissionBatcher } from './relayer_l1_submission_batcher.js';
import { createRelayerSubmission } from './relayer_submission.js';
import { RelayerTelemetry } from './relayer_telemetry.js';
import { type LoadedSigner, loadSigner } from './signers/index.js';
import { statePathForPortal } from './state/path.js';
import { openSqliteStateStore } from './state/sqlite_store.js';
import type { RelayerDeployment, StateStore } from './state/types.js';
import { HistoricalWithdrawalSupervisor } from './withdrawals/historical_withdrawal_supervisor.js';
import { startWithdrawalProcessor } from './withdrawals/index.js';

/**
 * Bootstrap the long-running relayer process.
 */
export interface RunRelayerOptions {
  shutdownSignal?: AbortSignal;
  teeSigner?: TeeSigner;
}

/** Bounded final telemetry flush on shutdown, so a hung exporter cannot block exit. */
const TELEMETRY_STOP_MS = 5_000;

export async function runRelayer(runConfig: RunConfig, opts: RunRelayerOptions = {}): Promise<void> {
  // Assert read URL is not mistakenly set to Flashbots
  assertNotFlashbots(runConfig.readL1RpcUrl);

  const manifest = await resolveDeploymentEnvManifest({
    deploymentEnvManifestUrl: runConfig.deploymentEnvManifestUrl,
    portal: runConfig.portal,
  });
  const currentPublicConfig = manifest.current.publicConfig;
  for (const skip of manifest.skipped) {
    console.warn(`manifest entry skipped label=${skip.label} portal=${skip.portal}: ${skip.reason}`);
  }
  const config = withResolvedSubsidyManagers(runConfig, currentPublicConfig);
  const historicalDeployments =
    config.modes.includes('withdrawals') && !config.disableSubmission ? manifest.historical : [];
  const deploymentCount = historicalDeployments.length + 1;
  const currentStatePath = statePathForPortal(config.state.sqlitePath, currentPublicConfig.portal, deploymentCount);
  const historicalStatePaths = historicalDeployments.map(deployment => ({
    deployment,
    statePath: statePathForPortal(config.state.sqlitePath, deployment.publicConfig.portal, deploymentCount),
  }));

  const node = createAztecNodeClient(config.aztecNodeUrl);
  const { publicClient, chainId } = await getL1PublicClient(config.readL1RpcUrl, node);

  let signer: LoadedSigner | undefined;
  let l1TxUtils: RelayerL1TxUtils | undefined;
  let l1SubmissionBatcher: RelayerL1SubmissionBatcher | undefined;
  // Unset on a chain with no Protect endpoint, where submission shares the read RPC and there is no split.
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
    l1TxUtils = createRelayerL1TxUtils(submission.client, submission.txUtilsConfig, submission.protectTxStatusUrl);
    l1SubmissionBatcher = new RelayerL1SubmissionBatcher({
      l1TxUtils,
      blockWindow: config.flashbotsBlockRange,
    });
  }

  const deployment = relayerDeploymentFromConfig(currentPublicConfig, chainId, config.modes);

  // Endpoint arrives through the standard OTel env vars set by the deploy; external operators set nothing
  // and every instrument is a no-op. The pinned entry's label is service.version.
  const telemetryClient = await initTelemetry({
    serviceName: 'oxide-relayer',
    serviceVersion: manifest.current.label,
  });
  const telemetry = new RelayerTelemetry(telemetryClient);
  if (telemetryClient.isEnabled() && (config.modes.includes('deposits') || config.modes.includes('withdrawals'))) {
    // Default 18 until the read lands. Tips recorded before that use the same scale as the failure fallback
    // This is to ensure that a delayed L1 RPC does not delay main work loop.
    void readPortalTokenDecimals(publicClient, currentPublicConfig.portal).then(decimals =>
      telemetry.setTipTokenDecimals(decimals),
    );
  }

  const state = await openSqliteStateStore(currentStatePath, deployment);
  const historicalSupervisors: HistoricalWithdrawalSupervisor[] = [];
  const currentServices: Array<{ stop(): Promise<void> }> = [];
  try {
    const priceOracle = new ChainlinkPriceOracle(publicClient, { chainId });
    console.log(
      [
        `oxide-relayer starting label=${manifest.current.label}`,
        `modes=${config.modes.join(',')}`,
        // Hostnames only: the read RPC URL embeds a provider API key.
        `l1ReadRpc=${rpcHost(config.readL1RpcUrl)}`,
        `l1SubmissionRpc=${submissionHost ?? '(none)'}`,
        `portal=${currentPublicConfig.portal}`,
        `rollupVersion=${currentPublicConfig.rollupVersion}`,
        `historicalWithdrawals=${historicalDeployments.length}`,
        `skippedDeployments=${manifest.skipped.length}`,
        `aztecNodeUrl=${config.aztecNodeUrl}`,
        `proverNodeUrl=${config.proverNodeUrl ? '(configured)' : '(none)'}`,
        `enclaveUrl=${currentPublicConfig.enclaveUrl || '(none)'}`,
        `state=${currentStatePath}`,
        signer ? `signer=${signer.backend}:${signer.address}` : 'signer=disabled',
        `submission=${config.disableSubmission ? 'disabled' : 'enabled'}`,
        `priceFeed=${priceOracle.feed.toString()}`,
      ].join(' '),
    );

    if (config.disableSubmission) {
      console.log('submission kill switch is active; relayer will not sign or broadcast L1 transactions.');
    }

    if (signer) {
      // Capture the address in a const: `signer` is a `let` and would not narrow inside the observer closure.
      const { address } = signer;
      telemetry.observeSignerBalance(() => publicClient.getBalance({ address }));
    }
    if (config.modes.includes('deposits')) {
      telemetry.observeSweepBacklog(async () => (await state.listPendingSIPASweeps()).length);
    }
    if (config.modes.includes('l1-operations')) {
      telemetry.observeL1OperationBacklog(async () => (await state.listPendingL1Operations()).length);
    }

    const deposits = config.modes.includes('deposits')
      ? await startDepositRelayer(
          config,
          currentPublicConfig,
          state,
          node,
          publicClient,
          chainId,
          l1TxUtils,
          l1SubmissionBatcher,
          priceOracle,
          telemetry,
        )
      : undefined;
    if (deposits) {
      currentServices.push(deposits);
    }

    const l1Operations = config.modes.includes('l1-operations')
      ? startL1OperationRelayer(
          config,
          currentPublicConfig,
          state,
          node,
          l1TxUtils,
          l1SubmissionBatcher,
          priceOracle,
          telemetry,
        )
      : undefined;
    if (l1Operations) {
      currentServices.push(l1Operations);
    }

    const withdrawals =
      config.modes.includes('withdrawals') && !config.disableSubmission && l1TxUtils && l1SubmissionBatcher
        ? await startWithdrawalProcessor(
            config,
            currentPublicConfig,
            state,
            l1TxUtils,
            l1SubmissionBatcher,
            node,
            priceOracle,
            telemetry,
            opts.teeSigner,
          )
        : undefined;
    if (withdrawals) {
      currentServices.push(withdrawals);
    }
    if (config.modes.includes('withdrawals') && config.disableSubmission) {
      console.log('withdrawals mode is enabled but submission is disabled; withdrawal processor will not start.');
    }

    const earlyProofs =
      config.modes.includes('epoch-proofs') && !config.disableSubmission && l1TxUtils && config.proverNodeUrl
        ? await startEarlyProofStarter(config, currentPublicConfig, l1TxUtils, priceOracle)
        : undefined;
    if (earlyProofs) {
      currentServices.push(earlyProofs);
    }

    const proverClaims =
      config.modes.includes('epoch-proofs') && !config.disableSubmission && l1TxUtils && l1SubmissionBatcher
        ? await startProverClaimCollector(config, currentPublicConfig, l1TxUtils, l1SubmissionBatcher, priceOracle)
        : undefined;
    if (proverClaims) {
      currentServices.push(proverClaims);
    }
    if (config.modes.includes('epoch-proofs') && config.disableSubmission) {
      console.log(
        'epoch-proofs mode is enabled but submission is disabled; early proof starter and claim collector will not start.',
      );
    }
    if (config.proverNodeUrl && !config.modes.includes('epoch-proofs')) {
      console.log(
        'prover node URL is configured but the epoch-proofs mode is not enabled; early epoch proofs will not run.',
      );
    }

    const fpcFunding =
      config.modes.includes('fpc-funding') && !config.disableSubmission && l1TxUtils && l1SubmissionBatcher
        ? startFpcFunderCaller(config, currentPublicConfig, l1TxUtils, l1SubmissionBatcher, priceOracle)
        : undefined;
    if (fpcFunding) {
      currentServices.push(fpcFunding);
    }
    if (config.modes.includes('fpc-funding') && config.disableSubmission) {
      console.log('fpc-funding mode is enabled but submission is disabled; FPC funder caller will not start.');
    }

    if (l1TxUtils && l1SubmissionBatcher) {
      for (const { deployment: historical, statePath } of historicalStatePaths) {
        const supervisor = createHistoricalWithdrawalSupervisor({
          historical,
          statePath,
          baseConfig: config,
          chainId,
          l1TxUtils,
          l1SubmissionBatcher,
          node,
          priceOracle,
          telemetry,
          teeSigner: opts.teeSigner,
        });
        historicalSupervisors.push(supervisor);
        supervisor.start();
      }
    }

    await waitForShutdown(opts.shutdownSignal);
  } finally {
    await Promise.allSettled(historicalSupervisors.map(supervisor => supervisor.stop()));
    await Promise.allSettled(currentServices.map(service => service.stop()));
    if (l1SubmissionBatcher) {
      await Promise.allSettled([l1SubmissionBatcher.stop()]);
    }
    // stop() with a timeout so shutdown does not hang if the exporter stalls.
    await Promise.allSettled([
      Promise.race([
        telemetryClient.stop(),
        new Promise<void>(resolve => setTimeout(resolve, TELEMETRY_STOP_MS).unref()),
      ]),
    ]);
    await Promise.allSettled(historicalSupervisors.map(supervisor => supervisor.close()));
    await state.close();
  }
}

function createHistoricalWithdrawalSupervisor(opts: {
  historical: ResolvedManifestDeployment;
  statePath: string;
  baseConfig: RunConfig;
  chainId: bigint;
  l1TxUtils: RelayerL1TxUtils;
  l1SubmissionBatcher: L1SubmissionBatcher;
  node: AztecNode;
  priceOracle: ChainlinkPriceOracle;
  telemetry: RelayerTelemetry;
  teeSigner?: TeeSigner;
}): HistoricalWithdrawalSupervisor {
  const { historical } = opts;
  const portal = historical.publicConfig.portal.toString();
  return new HistoricalWithdrawalSupervisor({
    label: historical.label,
    portal,
    start: async () => {
      const config = historicalWithdrawalConfig(opts.baseConfig, historical.publicConfig);
      const state = await openSqliteStateStore(
        opts.statePath,
        relayerDeploymentFromConfig(historical.publicConfig, opts.chainId, ['withdrawals']),
      );
      try {
        const processor = await startWithdrawalProcessor(
          config,
          historical.publicConfig,
          state,
          opts.l1TxUtils,
          opts.l1SubmissionBatcher,
          opts.node,
          opts.priceOracle,
          opts.telemetry,
          opts.teeSigner,
        );
        return { stop: () => processor.stop(), close: () => state.close() };
      } catch (error) {
        await state.close();
        throw error;
      }
    },
  });
}

/** The hostname of an L1 RPC URL, for logs that must not leak the provider API key the URL embeds. */
function rpcHost(url: string): string {
  return new URL(url).hostname;
}

/** Tip amounts are denominated in the portal underlying; a failed read keeps the 18-decimals default. */
async function readPortalTokenDecimals(publicClient: ViemPublicClient, portal: EthAddress): Promise<number> {
  try {
    const token = await new OxidePortalContract(publicClient, portal).getUnderlying();
    return await publicClient.readContract({ address: token.toString(), abi: erc20Abi, functionName: 'decimals' });
  } catch {
    return 18;
  }
}

/**
 * Fill in subsidy-manager addresses the CLI/`OXIDE_RELAYER_*` env didn't set from the deployment env manifest's
 * published defaults. Only resolves (and requires) the withdrawal manager when the withdrawals or epoch-proofs
 * mode is active and submission isn't disabled, matching `depositSubmission`'s existing deposits-mode gating.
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

/** Use deployment-specific withdrawal inputs while keeping the selected relayer's shared operating policy. */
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

/** Load the SDN list, build deposit-mode clients, start the deposit poll loop, and return a stop handle for both. */
async function startDepositRelayer(
  config: RunConfig,
  publicConfig: DeploymentEnvManifestPublicConfig,
  state: StateStore,
  node: AztecNode,
  publicClient: ViemPublicClient,
  chainId: bigint,
  l1TxUtils: RelayerL1TxUtils | undefined,
  l1SubmissionBatcher: L1SubmissionBatcher | undefined,
  priceOracle: ChainlinkPriceOracle,
  telemetry: RelayerTelemetry,
): Promise<{ stop(): Promise<void> }> {
  const sdn = await OfacSdnList.start(config.sdnUrl);
  telemetry.observeSdnListAge(() => sdn.lastRefreshedAt);
  const registry = publicConfig.registry;
  const sipaBroadcaster = publicConfig.sipaBroadcaster;

  const depositRelayer = await DepositRelayer.create({
    node,
    publicClient,
    l1TxUtils,
    l1SubmissionBatcher,
    store: state,
    registry,
    accountMetadataRegistry: publicConfig.accountMetadataRegistry,
    sipaFactory: publicConfig.sipaFactory,
    sipaBroadcaster,
    portal: publicConfig.portal,
    rollupVersion: publicConfig.rollupVersion,
    priceOracle,
    chainId,
    resolverScope: config.resolverScope,
    resolverAllowlist: config.resolverAllowlist,
    depositSubmission: config.depositSubmission,
    allowUnprofitable: config.allowUnprofitable,
    sanctionsList: sdn,
    funderLookbackBlocks: config.funderLookbackBlocks,
    logScanWindow: config.logScanWindow,
    predicate: config.predicate,
    telemetry,
    pollIntervalMs: config.depositPollIntervalMs,
  });
  depositRelayer.start();
  return {
    stop: async () => {
      await depositRelayer.stop();
      sdn.stop();
    },
  };
}

/** Build the L1 operation clients, start the poll loop, and return the relayer handle. */
function startL1OperationRelayer(
  config: RunConfig,
  publicConfig: DeploymentEnvManifestPublicConfig,
  state: StateStore,
  node: AztecNode,
  l1TxUtils: RelayerL1TxUtils | undefined,
  l1SubmissionBatcher: L1SubmissionBatcher | undefined,
  priceOracle: ChainlinkPriceOracle,
  telemetry: RelayerTelemetry,
): L1OperationRelayer {
  const relayer = L1OperationRelayer.create({
    node,
    store: state,
    sipaBroadcaster: publicConfig.sipaBroadcaster,
    rollupVersion: publicConfig.rollupVersion,
    l1OperationsSubmission: config.l1OperationsSubmission,
    executor: publicConfig.operationExecutor,
    l1TxUtils,
    l1SubmissionBatcher,
    priceOracle,
    telemetry,
    pollIntervalMs: config.l1OperationsPollIntervalMs,
  });
  relayer.start();
  return relayer;
}

function startFpcFunderCaller(
  config: RunConfig,
  publicConfig: DeploymentEnvManifestPublicConfig,
  l1TxUtils: RelayerL1TxUtils,
  l1SubmissionBatcher: L1SubmissionBatcher,
  priceOracle: ChainlinkPriceOracle,
): FpcFunderCaller {
  const caller = FpcFunderCaller.create({
    fpcFunder: publicConfig.fpcFunder,
    executor: publicConfig.operationExecutor,
    l1TxUtils,
    l1SubmissionBatcher,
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
