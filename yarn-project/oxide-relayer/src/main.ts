import type { ViemPublicClient } from '@aztec/ethereum/types';

import { OxidePortalContract, depositTokensFor } from '@oxide/l1-contracts';
import { FleetSigner } from '@oxide/oxide-client/fleet_signer.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';
import { L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';
import type { TeeSigner } from '@oxide/oxide-lib/types.js';
import { initTelemetry } from '@oxide/telemetry';
import { OFAC_SDN_LIST_URL, OfacSdnList } from '@oxide/watcher-lib/sanctions';

import { ChainlinkPriceOracle, type RelayerL1TxUtils, createRelayerL1TxUtils } from '@atlatl/atlatl-js';
import { zeroAddress } from 'viem';

import type { RunConfig } from './cli/config.js';
import { type ResolvedManifestDeployment, resolveDeploymentEnvManifest } from './config/deployment_env_manifest.js';
import { FpcFunderCaller } from './fpc_funding/fpc_funder_caller.js';
import { L1OperationRelayer } from './l1_operations/l1_operation_relayer.js';
import { WithdrawalCompletion } from './l1_operations/withdrawal_completion.js';
import { assertNotFlashbots } from './l1_submission_rpc.js';
import { getL1PublicClient } from './l1_utils.js';
import { startEarlyProofStarter } from './prover/start_early_proof_starter.js';
import { startProverClaimCollector } from './prover/start_prover_claim_collector.js';
import { RelayerL1SubmissionBatcher } from './relayer_l1_submission_batcher.js';
import { createRelayerSubmission } from './relayer_submission.js';
import { RelayerTelemetry } from './relayer_telemetry.js';
import { type LoadedSigner, loadSigner } from './signers/index.js';
import { openSqliteStateStore } from './state/sqlite_store.js';
import type { RelayerDeployment } from './state/types.js';

/**
 * Bootstrap the long-running relayer process.
 */
export interface RunRelayerOptions {
  shutdownSignal?: AbortSignal;
  teeSigner?: TeeSigner;
}

/** Bounded final telemetry flush on shutdown, so a hung exporter cannot block exit. */
const TELEMETRY_STOP_MS = 5_000;

export async function runRelayer(config: RunConfig, opts: RunRelayerOptions = {}): Promise<void> {
  // Assert read URL is not mistakenly set to Flashbots
  assertNotFlashbots(config.readL1RpcUrl);

  const manifest = await resolveDeploymentEnvManifest({
    deploymentEnvManifestUrl: config.deploymentEnvManifestUrl,
    portal: config.portal,
  });
  const currentPublicConfig = manifest.current.publicConfig;
  assertSubsidyManagersPublished(config, manifest.current);
  // `{portal}` expands to the pinned deployment's portal, so two deployments never share a database.
  const currentStatePath = config.state.sqlitePath.replaceAll(
    '{portal}',
    currentPublicConfig.portal.toString().toLowerCase(),
  );

  const node = createNodeClient({ url: config.aztecNodeUrl, apiKey: config.aztecNodeApiKey });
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
      l1MinPriorityFeeGwei: config.l1MinPriorityFeeGwei,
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

  const deployment: RelayerDeployment = {
    chainId,
    portal: currentPublicConfig.portal.toString(),
    l2Token: currentPublicConfig.l2Token.toString(),
    rollupVersion: currentPublicConfig.rollupVersion,
  };
  if (config.modes.includes('l1-operations')) {
    deployment.sipaBroadcaster = currentPublicConfig.sipaBroadcaster.toString();
  }

  // Endpoint arrives through the standard OTel env vars set by the deploy; external operators set nothing
  // and every instrument is a no-op. The pinned entry's label is service.version.
  const telemetryClient = await initTelemetry({
    serviceName: 'oxide-relayer',
    serviceVersion: manifest.current.label,
  });
  const telemetry = new RelayerTelemetry(telemetryClient);

  const needsSdn = config.modes.includes('l1-operations') && !config.disableSubmission;
  const sdn = needsSdn ? await OfacSdnList.start(config.sdnUrl) : undefined;
  if (sdn) {
    telemetry.observeSdnListAge(() => sdn.lastRefreshedAt);
  }

  const state = await openSqliteStateStore(currentStatePath, deployment);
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
        `aztecNodeUrl=${config.aztecNodeUrl}`,
        `aztecNodeApiKey=${config.aztecNodeApiKey ? '(configured)' : '(none)'}`,
        `proverNodeUrl=${config.proverNodeUrl ? '(configured)' : '(none)'}`,
        `enclaveUrl=${currentPublicConfig.enclaveUrl || '(none)'}`,
        `state=${currentStatePath}`,
        signer ? `signer=${signer.backend}:${signer.address}` : 'signer=disabled',
        `submission=${config.disableSubmission ? 'disabled' : 'enabled'}`,
        `priceFeed=${priceOracle.feed.toString()}`,
        `sdn=${sdn ? rpcHost(config.sdnUrl ?? OFAC_SDN_LIST_URL) : '(none)'}`,
        `l1OperationScreening=${
          config.modes.includes('l1-operations') && !config.disableSubmission ? 'enabled' : 'disabled'
        }`,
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
    if (config.modes.includes('l1-operations')) {
      telemetry.observeL1OperationBacklog(async () => (await state.listPendingL1Operations()).length);
      telemetry.observeL1OperationWaiting(async () => {
        const [balance, proven] = await Promise.all([
          state.listWaitingL1Operations(L1OperationConditionKind.Balance),
          state.listWaitingL1Operations(L1OperationConditionKind.MessageInOutbox),
        ]);
        return balance.length + proven.length;
      });

      if (config.l1OperationsSubmission) {
        await assertSimulateV1Supported(publicClient, config.readL1RpcUrl);
      }
      const portal = new OxidePortalContract(publicClient, currentPublicConfig.portal);
      if (!opts.teeSigner && !currentPublicConfig.enclaveUrl) {
        throw new Error('no enclave is published for this deployment; withdrawal operations cannot be completed.');
      }
      const withdrawalSigner = opts.teeSigner ?? (await FleetSigner.connect(currentPublicConfig.enclaveUrl, portal));
      const l1Operations = L1OperationRelayer.create({
        node,
        publicClient,
        store: state,
        sipaBroadcaster: currentPublicConfig.sipaBroadcaster,
        supportedTokens: depositTokensFor(chainId, await portal.getUnderlying()),
        l1OperationsSubmission: config.l1OperationsSubmission,
        allowUnprofitable: config.allowUnprofitable,
        executor: currentPublicConfig.operationExecutor,
        l1TxUtils,
        l1SubmissionBatcher,
        sanctionsList: sdn,
        withdrawalCompletion: new WithdrawalCompletion(
          node,
          portal,
          currentPublicConfig.l2Token,
          withdrawalSigner,
          currentPublicConfig.plainWithdrawalExecutor,
          currentPublicConfig.operationExecutor,
          currentPublicConfig.withdrawalSubsidyManager,
        ),
        predicate: config.predicate,
        logScanWindow: config.logScanWindow,
        priceOracle,
        telemetry,
        pollIntervalMs: config.l1OperationsPollIntervalMs,
      });
      l1Operations.start();
      currentServices.push(l1Operations);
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

    if (config.modes.includes('fpc-funding') && !config.disableSubmission && l1TxUtils && l1SubmissionBatcher) {
      const fpcFunding = FpcFunderCaller.create({
        fpcFunder: currentPublicConfig.fpcFunder,
        executor: currentPublicConfig.operationExecutor,
        l1TxUtils,
        l1SubmissionBatcher,
        priceOracle,
        allowUnprofitable: config.allowUnprofitable,
        pollIntervalMs: config.fpcFundingPollIntervalMs,
      });
      fpcFunding.start();
      currentServices.push(fpcFunding);
    }
    if (config.modes.includes('fpc-funding') && config.disableSubmission) {
      console.log('fpc-funding mode is enabled but submission is disabled; FPC funder caller will not start.');
    }

    await waitForShutdown(opts.shutdownSignal);
  } finally {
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
    await state.close();
    sdn?.stop();
  }
}

/** The hostname of an L1 RPC URL, for logs that must not leak the provider API key the URL embeds. */
function rpcHost(url: string): string {
  return new URL(url).hostname;
}

/**
 * The l1-operations screen reads the logs of an `eth_simulateV1` run, so a read RPC without the method cannot
 * execute an operation. One trivial simulation at startup fails the process instead of deferring every operation
 * forever. Providers answer an unsupported method in different ways (`-32601`, custom messages, plain-text HTTP
 * bodies), so every error counts as unsupported.
 */
export async function assertSimulateV1Supported(
  client: Pick<ViemPublicClient, 'simulateBlocks'>,
  readL1RpcUrl: string,
): Promise<void> {
  try {
    await client.simulateBlocks({ blocks: [{ calls: [{ to: zeroAddress }] }] });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `l1-operations mode needs a read RPC that supports eth_simulateV1; ${rpcHost(readL1RpcUrl)} answered: ${message}`,
    );
  }
}

// This is a bit messed up as it enforces this now only when epoch proof mode is enabled as in the withdrawals mode
// the subsidy manager is now encoded directly in the user supplied calldata. This will get purged soon.
export function assertSubsidyManagersPublished(config: RunConfig, current: ResolvedManifestDeployment): void {
  if (config.disableSubmission || !config.modes.includes('epoch-proofs')) {
    return;
  }
  if (current.publicConfig.withdrawalSubsidyManager.isZero()) {
    throw new Error(
      `deployment ${current.publicConfig.portal} (${current.label}) publishes the zero address for withdrawalSubsidyManager.`,
    );
  }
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
