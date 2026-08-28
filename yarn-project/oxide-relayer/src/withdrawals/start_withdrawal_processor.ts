import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';

import { OxideTippedWithdrawalProcessor } from '@oxide/atlatl-oxide/index.js';
import type { WithdrawalJobStore } from '@oxide/atlatl-oxide/withdrawal_store.js';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import {
  PlainWithdrawalExecutorContract,
  assertPlainWithdrawalExecutorBinding,
} from '@oxide/l1-contracts/plain_withdrawal_executor.js';
import { FleetSigner } from '@oxide/oxide-client/fleet_signer.js';

import type { ChainlinkPriceOracle, L1SubmissionBatcher, RelayerL1TxUtils } from '@atlatl/atlatl-js';

import type { RunConfig } from '../cli/config.js';
import type { DeploymentEnvManifestPublicConfig } from '../config/deployment_env_manifest.js';
import type { RelayerTelemetry } from '../relayer_telemetry.js';
import type { StateStore } from '../state/types.js';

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
): Promise<OxideTippedWithdrawalProcessor> {
  const enclaveUrl = publicConfig.enclaveUrl;
  if (!enclaveUrl) {
    throw new Error('withdrawals mode requires enclaveUrl in the deployment env manifest public config.');
  }

  const portalContract = new OxidePortalContract(l1TxUtils.client, publicConfig.portal);
  await assertPlainWithdrawalExecutorBinding(
    new PlainWithdrawalExecutorContract(l1TxUtils.client, publicConfig.plainWithdrawalExecutor),
    portalContract,
  );
  const teeSigner = await FleetSigner.connect(enclaveUrl, portalContract);

  // Fresh-DB replay point: the first block of the configured start checkpoint. The store's own cursor wins once
  // it exists, so this only applies on a brand-new state database.
  const fromBlock = await resolveStartBlock(node, config.withdrawalStartCheckpoint);

  const processor = await OxideTippedWithdrawalProcessor.create({
    node,
    portalAddress: publicConfig.portal,
    operationExecutor: publicConfig.operationExecutor,
    plainWithdrawalExecutor: publicConfig.plainWithdrawalExecutor,
    plainWithdrawalSubsidyManager: publicConfig.plainWithdrawalSubsidyManager,
    resolveWithdrawalPayload: async (contentHash, userPayloadHash) =>
      (await state.getWithdrawalPayload(contentHash, userPayloadHash))?.payload,
    teeSigner,
    l1TxUtils,
    l1SubmissionBatcher,
    priceOracle,
    withdrawalPolicy: {
      minWithdrawalTip: config.withdrawalMinTip,
      minWithdrawalProfit: config.withdrawalMinProfit,
      minWithdrawalProfitMarginBps: config.withdrawalMinProfitMarginBps,
    },
    allowUnprofitable: config.allowUnprofitable,
    txSourceOptions: fromBlock !== undefined ? { fromBlock } : undefined,
    sanctionsScreening: config.sanctionsScreening,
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
    onJobReconciled: telemetry && (outcome => telemetry.withdrawalJobReconciled(outcome)),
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
