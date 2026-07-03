import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';

import { OxideTippedWithdrawalProcessor } from '@oxide/atlatl-oxide/index.js';
import type { WithdrawalJobStore } from '@oxide/atlatl-oxide/withdrawal_store.js';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { FleetSigner } from '@oxide/oxide-client/fleet_signer.js';
import type { TeeSigner } from '@oxide/oxide-lib/types.js';

import type { ChainlinkPriceOracle, L1SubmissionBatcher, RelayerL1TxUtils } from '@atlatl/atlatl-js';

import type { RunConfig } from '../cli/config.js';
import type { DeploymentEnvManifestPublicConfig } from '../config/deployment_env_manifest.js';
import type { RelayerTelemetry } from '../relayer_telemetry.js';
import type { StateStore } from '../state/types.js';

export interface StartWithdrawalProcessorOptions {
  /** Test-only seam for running against an in-process enclave signer. */
  teeSigner?: TeeSigner;
}

/** Start the Atlatl withdrawal processor for the configured portal and enclave. */
export async function startWithdrawalProcessor(
  config: RunConfig,
  publicConfig: DeploymentEnvManifestPublicConfig,
  state: StateStore,
  l1TxUtils: RelayerL1TxUtils,
  l1SubmissionBatcher: L1SubmissionBatcher,
  node: AztecNode,
  priceOracle: ChainlinkPriceOracle,
  telemetry?: RelayerTelemetry,
  opts: StartWithdrawalProcessorOptions = {},
): Promise<OxideTippedWithdrawalProcessor> {
  const enclaveUrl = publicConfig.enclaveUrl;
  if (!enclaveUrl) {
    throw new Error('withdrawals mode requires enclaveUrl in the deployment env manifest public config.');
  }

  const subsidyManager = config.withdrawalSubsidyManager;
  if (!subsidyManager) {
    throw new Error('--withdrawal-subsidy-manager is required when the withdrawals mode submits L1 transactions.');
  }

  const portalContract = new OxidePortalContract(l1TxUtils.client, publicConfig.portal);
  const poolAddress = await portalContract.getPool();
  const teeSigner = opts.teeSigner ?? (await FleetSigner.connect(enclaveUrl, portalContract));

  // Fresh-DB replay point: the first block of the configured start checkpoint. The store's own cursor wins once
  // it exists, so this only applies on a brand-new state database.
  const fromBlock = await resolveStartBlock(node, config.withdrawalStartCheckpoint);

  const processor = await OxideTippedWithdrawalProcessor.create({
    node,
    poolAddress,
    portalAddress: publicConfig.portal,
    subsidyManagerAddress: subsidyManager,
    operationExecutor: publicConfig.operationExecutor,
    teeSigner,
    l1TxUtils,
    l1SubmissionBatcher,
    priceOracle,
    batchingPolicy: {
      minWithdrawalTip: config.withdrawalMinTip,
      minBatchProfit: config.withdrawalMinBatchProfit,
      minBatchProfitMarginBps: config.withdrawalMinBatchProfitMarginBps,
    },
    allowUnprofitable: config.allowUnprofitable,
    txSourceOptions: fromBlock !== undefined ? { fromBlock } : undefined,
    sanctionsScreening: config.predicate,
    maxRetries: config.withdrawalMaxRetries,
    deferralBackoffMs: config.withdrawalDeferralBackoffMs,
    createStore: async portal => {
      const store = await state.createWithdrawalJobStore([portal]);
      if (!telemetry) {
        return store;
      }
      telemetry.observeWithdrawalJobs(store);
      return meterTombstones(store, telemetry);
    },
    onBatchReconciled: telemetry && (outcome => telemetry.withdrawalBatchReconciled(outcome)),
    onError: error => {
      console.error(`withdrawal processor error: ${error}`);
    },
  });

  await processor.start();
  return processor;
}

/**
 * Counts jobs written with status 'failed'. The status is terminal and written once, so every builder, manager,
 * and publisher tombstone counts exactly one failure.
 */
function meterTombstones(store: WithdrawalJobStore, telemetry: RelayerTelemetry): WithdrawalJobStore {
  return {
    addJobs: (cursor, jobs, throwIfExists) => store.addJobs(cursor, jobs, throwIfExists),
    getJobs: query => store.getJobs(query),
    countJobs: query => store.countJobs(query),
    updateJobs: async (jobs, throwIfMissing) => {
      await store.updateJobs(jobs, throwIfMissing);
      telemetry.withdrawalsFailed(jobs.filter(job => job.status === 'failed').length);
    },
    deleteJobs: (jobs, throwIfMissing) => store.deleteJobs(jobs, throwIfMissing),
    pruneJobs: bound => store.pruneJobs(bound),
    getCursor: () => store.getCursor(),
    getCursors: () => store.getCursors(),
  };
}

async function resolveStartBlock(node: AztecNode, startCheckpoint?: number): Promise<BlockNumber | undefined> {
  if (startCheckpoint === undefined) {
    return undefined;
  }
  const [checkpoint] = await node.getCheckpoints(CheckpointNumber(startCheckpoint), 1);
  if (!checkpoint || checkpoint.blockCount === 0) {
    throw new Error(`--withdrawal-start-checkpoint ${startCheckpoint} does not resolve to a checkpoint with blocks.`);
  }
  return checkpoint.startBlock;
}
