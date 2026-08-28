import type { EthAddress } from '@aztec/aztec.js/addresses';
import { type AztecNode, createAztecNodeClient } from '@aztec/aztec.js/node';
import type { ViemPublicClient } from '@aztec/ethereum/types';

import { OxidePortalContract } from '@oxide/l1-contracts';
import { initTelemetry } from '@oxide/telemetry';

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
import { openSqliteStateStore } from './state/sqlite_store.js';
import type { RelayerDeployment, StateStore } from './state/types.js';
import { WithdrawalPayloadWatcher, startWithdrawalProcessor } from './withdrawals/index.js';

/**
 * Bootstrap the long-running relayer process.
 */
export interface RunRelayerOptions {
  shutdownSignal?: AbortSignal;
}

/** Bounded final telemetry flush on shutdown, so a hung exporter cannot block exit. */
const TELEMETRY_STOP_MS = 5_000;

export async function runRelayer(runConfig: RunConfig, opts: RunRelayerOptions = {}): Promise<void> {
  // Assert read URL is not mistakenly set to Flashbots
  assertNotFlashbots(runConfig.readL1RpcUrl);

  const manifest = await resolveDeploymentEnvManifest({
    deploymentEnvManifestUrl: runConfig.deploymentEnvManifestUrl,
    version: runConfig.version,
  });
  const config = withResolvedSubsidyManagers(runConfig, manifest.publicConfig);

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

  const deployment = relayerDeploymentFromConfig(manifest.publicConfig, chainId, config.modes);

  // Endpoint arrives through the standard OTel env vars set by the deploy; external operators set nothing
  // and every instrument is a no-op. The selected manifest version doubles as service.version.
  const telemetryClient = await initTelemetry({
    serviceName: 'oxide-relayer',
    serviceVersion: manifest.selectedVersion,
  });
  const telemetry = new RelayerTelemetry(telemetryClient);
  if (telemetryClient.isEnabled() && (config.modes.includes('deposits') || config.modes.includes('withdrawals'))) {
    // Default 18 until the read lands. Tips recorded before that use the same scale as the failure fallback
    // This is to ensure that a delayed L1 RPC does not delay main work loop.
    void readPortalTokenDecimals(publicClient, manifest.publicConfig.portal).then(decimals =>
      telemetry.setTipTokenDecimals(decimals),
    );
  }

  const state = await openSqliteStateStore(config.state.sqlitePath, deployment);
  try {
    const priceOracle = new ChainlinkPriceOracle(publicClient, { chainId });
    console.log(
      [
        `oxide-relayer starting version=${manifest.selectedVersion}`,
        `modes=${config.modes.join(',')}`,
        // Hostnames only: the read RPC URL embeds a provider API key.
        `l1ReadRpc=${rpcHost(config.readL1RpcUrl)}`,
        `l1SubmissionRpc=${submissionHost ?? '(none)'}`,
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
          manifest.publicConfig,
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

    const l1Operations = config.modes.includes('l1-operations')
      ? startL1OperationRelayer(
          config,
          manifest.publicConfig,
          state,
          node,
          l1TxUtils,
          l1SubmissionBatcher,
          priceOracle,
          telemetry,
        )
      : undefined;

    const withdrawals =
      config.modes.includes('withdrawals') && !config.disableSubmission && l1TxUtils && l1SubmissionBatcher
        ? await startWithdrawalProcessor(
            config,
            manifest.publicConfig,
            state,
            l1TxUtils,
            l1SubmissionBatcher,
            node,
            priceOracle,
            telemetry,
          )
        : undefined;
    const withdrawalPayloads = config.modes.includes('withdrawals')
      ? startWithdrawalPayloadWatcher(config, manifest.publicConfig, state, node)
      : undefined;
    if (config.modes.includes('withdrawals') && config.disableSubmission) {
      console.log('withdrawals mode is enabled but submission is disabled; withdrawal processor will not start.');
    }

    const earlyProofs =
      config.modes.includes('epoch-proofs') && !config.disableSubmission && l1TxUtils && config.proverNodeUrl
        ? await startEarlyProofStarter(config, manifest.publicConfig, l1TxUtils, priceOracle)
        : undefined;

    const proverClaims =
      config.modes.includes('epoch-proofs') && !config.disableSubmission && l1TxUtils && l1SubmissionBatcher
        ? await startProverClaimCollector(config, manifest.publicConfig, l1TxUtils, l1SubmissionBatcher, priceOracle)
        : undefined;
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
        ? startFpcFunderCaller(config, manifest.publicConfig, l1TxUtils, l1SubmissionBatcher, priceOracle)
        : undefined;
    if (config.modes.includes('fpc-funding') && config.disableSubmission) {
      console.log('fpc-funding mode is enabled but submission is disabled; FPC funder caller will not start.');
    }

    await waitForShutdown(opts.shutdownSignal);
    const stopPromises = [
      deposits?.stop() ?? Promise.resolve(),
      l1Operations?.stop() ?? Promise.resolve(),
      withdrawals?.stop() ?? Promise.resolve(),
      withdrawalPayloads?.stop() ?? Promise.resolve(),
      earlyProofs?.stop() ?? Promise.resolve(),
      proverClaims?.stop() ?? Promise.resolve(),
      fpcFunding?.stop() ?? Promise.resolve(),
    ];
    await l1SubmissionBatcher?.stop();
    await Promise.all(stopPromises);
  } finally {
    // stop() with a timeout so shutdown does not hang if the exporter stalls.
    await Promise.race([
      telemetryClient.stop(),
      new Promise<void>(resolve => setTimeout(resolve, TELEMETRY_STOP_MS).unref()),
    ]);
    await state.close();
  }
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
  const needsWithdrawalSubsidyManager = config.modes.includes('withdrawals') && !config.disableSubmission;
  const withdrawalSubsidyManager = needsWithdrawalSubsidyManager
    ? resolveSubsidyManager({
        cliValue: config.withdrawalSubsidyManager,
        manifestValue: publicConfig.withdrawalSubsidyManager,
        flag: '--withdrawal-subsidy-manager',
        envVar: 'OXIDE_RELAYER_WITHDRAWAL_SUBSIDY_MANAGER',
      })
    : config.withdrawalSubsidyManager;
  const proverSubsidyManager =
    config.modes.includes('epoch-proofs') && !config.disableSubmission
      ? resolveSubsidyManager({
          cliValue: config.proverSubsidyManager,
          manifestValue: publicConfig.proverSubsidyManager,
          flag: '--prover-subsidy-manager',
          envVar: 'OXIDE_RELAYER_PROVER_SUBSIDY_MANAGER',
        })
      : config.proverSubsidyManager;
  return { ...config, depositSubmission, withdrawalSubsidyManager, proverSubsidyManager };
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
  if (modes.includes('deposits') || modes.includes('l1-operations') || modes.includes('withdrawals')) {
    deployment.sipaBroadcaster = publicConfig.sipaBroadcaster.toString();
  }
  return deployment;
}

/** Start payload discovery even when submission is disabled. Payload availability does not require a signer. */
function startWithdrawalPayloadWatcher(
  config: RunConfig,
  publicConfig: DeploymentEnvManifestPublicConfig,
  state: StateStore,
  node: AztecNode,
): WithdrawalPayloadWatcher {
  const watcher = WithdrawalPayloadWatcher.create({
    node,
    store: state,
    sipaBroadcaster: publicConfig.sipaBroadcaster,
    rollupVersion: publicConfig.rollupVersion,
    pollIntervalMs: config.l1OperationsPollIntervalMs,
  });
  watcher.start();
  return watcher;
}

/** Build deposit-mode clients, start the deposit poll loop, and return the relayer handle. */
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
): Promise<DepositRelayer> {
  const registry = publicConfig.registry;
  const sipaBroadcaster = publicConfig.sipaBroadcaster;

  const depositRelayer = await DepositRelayer.create({
    node,
    publicClient,
    l1TxUtils,
    l1SubmissionBatcher,
    store: state,
    registry,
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
    sanctionsScreening: config.sanctionsScreening,
    telemetry,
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
    allowUnprofitable: config.allowUnprofitable,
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
