import { OutboxContract } from '@aztec/ethereum/contracts';
import { type L1TxRequest, L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';

import { PoolAbi } from '@oxide/l1-contracts';
import { PoolContract, toRewardContextArgs } from '@oxide/l1-contracts/pool.js';

import { type TransactionReceipt, encodeFunctionData } from 'viem';

import { QueuedL1TxUtils } from '../queued_l1_tx_utils.js';
import { computeSafeGasPriceWei } from '../subsidy_model.js';
import { CandidateWithdrawalJob, PortalConfig, ProvenWithdrawalJob, WithdrawalJob, portalId } from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';

/** Outcome of one attempted batch, reported after the store reconciliation is written. */
export interface BatchReconciliation {
  /** Mined receipt of the batch tx; undefined when the send itself failed. */
  receipt?: TransactionReceipt;
  /** Jobs whose withdrawal consumed on the Outbox; they are hard-deleted from the store. */
  settled: CandidateWithdrawalJob[];
  /** Jobs returned to the retry pool. */
  retrying: number;
  /** Jobs tombstoned after exhausting their submission retries. */
  failed: number;
}

export interface BatchPublisherOptions {
  store: WithdrawalJobStore;
  pool: PoolContract;
  outbox: OutboxContract;
  portals: PortalConfig[];
  l1TxUtils: L1TxUtils;
  maxRetries: number;
  onError?: (error: unknown) => void | Promise<void>;
  /** Observability hook; a stale batch that was never attempted does not report. */
  onBatchReconciled?: (outcome: BatchReconciliation) => void | Promise<void>;
  log?: Logger;
}

export class BatchPublisher {
  private publishQueue = new SerialQueue();
  private readonly subsidyModelByPortal = new Map<string, PortalConfig['subsidyModel']>();
  private readonly log: Logger;

  constructor(private readonly options: BatchPublisherOptions) {
    for (const { context, subsidyModel } of options.portals) {
      this.subsidyModelByPortal.set(portalId(context.l1Portal), subsidyModel);
    }
    this.log = options.log ?? createLogger('atlatl:batch-publisher');
  }

  start(): void {
    this.publishQueue.start();
  }

  addBatch(batch: CandidateWithdrawalJob[]): void {
    this.publishQueue
      .put(() => this.publishBatch(batch))
      .catch(error => {
        console.error('Error publishing batch', error);
      });
  }

  async stop() {
    await this.publishQueue.cancel();
  }

  private async publishBatch(batch: CandidateWithdrawalJob[]): Promise<void> {
    if (batch.length === 0) {
      return;
    }

    // A stale batch (a job dropped from candidates, e.g. by a re-org) was never ours to submit: return its survivors
    // to the proven pool with the budget intact, ready for the next poll.
    if (await this.isBatchStale(batch)) {
      this.log.warn('Skipping batch: some jobs are no longer candidates');
      await this.deferBatch(batch);
      return;
    }

    const { l1Portal, subsidyManager } = batch[0].portal;
    const withdrawals = batch.map(toWithdrawalRequest);
    const args = [l1Portal.toString(), subsidyManager.toString(), withdrawals] as const;
    const contract = this.options.pool.getContract();
    const account = this.options.l1TxUtils.getSenderAddress().toString();

    let receipt: TransactionReceipt | undefined;
    try {
      // Simulate first so a batch that would revert outright fails before we spend gas.
      await contract.simulate.processWithdrawals(args, { account });
      const data = encodeFunctionData({ abi: PoolAbi, functionName: 'processWithdrawals', args });

      receipt = await this.send({ to: this.options.pool.address.toString(), data }, l1Portal);
    } catch (error) {
      this.log.error(`Error publishing batch: ${error}`);
      await this.options.onError?.(error);
    }

    await this.reconcileAttemptedBatch(batch, receipt);
  }

  private async reconcileAttemptedBatch(batch: CandidateWithdrawalJob[], receipt?: TransactionReceipt): Promise<void> {
    const toDelete: CandidateWithdrawalJob[] = [];
    const toUpdate: WithdrawalJob[] = [];
    let failed = 0;
    for (const job of batch) {
      // Withdrawals that actually consumed are done: hard-deleted, since the Outbox record is now the source of
      // truth and the job can never be resubmitted.
      if (await this.options.outbox.hasMessageBeenConsumedAtEpoch(job.tx.epochNumber, job.message.leafId)) {
        toDelete.push(job);
        continue;
      }
      // The rest either were skipped (a per-op revert) or never landed. Mark them 'retrying' unless they have
      // exhausted their retry budget.
      const retries = job.retries + 1;
      if (retries > this.options.maxRetries) {
        const failureReason = `after ${job.retries} submission retries`;
        const error = new Error(`Failing job ${job.id}: ${failureReason}`);
        this.log.error(error.message);
        await this.options.onError?.(error);
        toUpdate.push({ ...job, status: 'failed', failureReason });
        failed++;
      } else {
        toUpdate.push({ ...job, status: 'retrying', retries });
      }
    }
    await this.options.store.deleteJobs(toDelete);
    await this.options.store.updateJobs(toUpdate);
    try {
      await this.options.onBatchReconciled?.({
        receipt,
        settled: toDelete,
        retrying: toUpdate.length - failed,
        failed,
      });
    } catch (error) {
      // The hook is observability-only; it must not fail the publish queue.
      this.log.error(`Error in onBatchReconciled hook: ${error}`);
    }
  }

  // Return a stale batch to the proven pool with the retry budget intact, eligible again on the next poll.
  private async deferBatch(batch: CandidateWithdrawalJob[]): Promise<void> {
    // A batch can be stale because a re-org dropped one of its jobs: updateJobs skips any id no longer in the store.
    const throwIfMissing = false;
    await this.options.store.updateJobs(
      batch.map(job => ({ ...job, status: 'proven', deferredUntil: undefined })),
      throwIfMissing,
    );
  }

  /**
   * Reads the subsidy model's gas-price ceiling and tip reimbursement cap, and sends the batch at the highest
   * `maxFeePerGas` that still clears the model's profit floor. The priority fee is clamped to the model's tip
   * reimbursement cap.
   */
  private async send(request: L1TxRequest, l1Portal: PortalConfig['context']['l1Portal']): Promise<TransactionReceipt> {
    const { l1TxUtils } = this.options;
    if (!(l1TxUtils instanceof QueuedL1TxUtils)) {
      const { receipt } = await l1TxUtils.sendAndMonitorTransaction(request);
      return receipt;
    }

    const subsidyModel = this.subsidyModelByPortal.get(portalId(l1Portal));
    const network = await l1TxUtils.getGasPrice();
    const maxFeePerGas = computeSafeGasPriceWei({
      networkGasPriceWei: network.maxFeePerGas,
      maxGasPriceWei: await subsidyModel?.getMaxGasPriceWei?.(),
    });
    const tipCap = await subsidyModel?.getMaxPriorityFeeWei?.();
    const maxPriorityFeePerGas =
      tipCap !== undefined && tipCap < network.maxPriorityFeePerGas ? tipCap : network.maxPriorityFeePerGas;
    const { receipt } = await l1TxUtils.sendAndMonitorTransactionWithGasPrice(request, undefined, {
      maxFeePerGas,
      maxPriorityFeePerGas,
    });
    return receipt;
  }

  // A batch is stale if any of its jobs is no longer a candidate in the store (e.g. removed by a re-org).
  private async isBatchStale(batch: CandidateWithdrawalJob[]): Promise<boolean> {
    const portal = batch[0].portal;
    const candidateJobs = await this.options.store.getJobs({ portal: portal.l1Portal, statuses: ['candidate'] });
    const candidateIds = new Set(candidateJobs.map(job => job.id));
    return batch.some(job => !candidateIds.has(job.id));
  }
}

export function toWithdrawalRequest(job: ProvenWithdrawalJob | CandidateWithdrawalJob) {
  return {
    processData: job.processData!,
    subsidyContext: toRewardContextArgs({
      operationSelector: job.message.operationSelector,
      epochNumber: job.tx.epochNumber,
      messageLeafIndex: job.message.membershipWitness.leafIndex,
      pathLength: BigInt(job.message.membershipWitness.siblingPath.pathSize),
      tip: job.message.processorTip,
      policyData: job.message.policyData,
    }),
  };
}
