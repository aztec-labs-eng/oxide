import { OutboxContract } from '@aztec/ethereum/contracts';
import { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';

import { PoolAbi } from '@oxide/l1-contracts';
import { PoolContract, toRewardContextArgs } from '@oxide/l1-contracts/pool.js';

import { type Hex, encodeFunctionData } from 'viem';

import { CandidateWithdrawalJob, PortalConfig, ProvenWithdrawalJob, WithdrawalJob, portalId } from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';

export interface BatchPublisherOptions {
  store: WithdrawalJobStore;
  pool: PoolContract;
  outbox: OutboxContract;
  portals: PortalConfig[];
  allowSkip: boolean;
  l1TxUtils: L1TxUtils;
  defaultMinWithdrawalReward: bigint;
  defaultMinBatchReward: bigint;
  maxRetries: number;
  deferralBackoffMs: number;
  onError?: (error: unknown) => void | Promise<void>;
  log?: Logger;
}

export class BatchPublisher {
  private publishQueue = new SerialQueue();
  private readonly floorsByPortal = new Map<string, { perOp: bigint; batch: bigint }>();
  private readonly log: Logger;

  constructor(private readonly options: BatchPublisherOptions) {
    for (const { context, policy } of options.portals) {
      this.floorsByPortal.set(portalId(context.l1Portal), {
        perOp: policy?.minWithdrawalReward ?? options.defaultMinWithdrawalReward,
        batch: policy?.minBatchReward ?? options.defaultMinBatchReward,
      });
    }

    this.log = options.log ?? createLogger('atlatl:batch-publisher');
  }

  start(): void {
    this.publishQueue.start();
  }

  addBatch(batch: CandidateWithdrawalJob[], reassess: () => Promise<boolean>): void {
    this.publishQueue
      .put(() => this.publishBatch(batch, reassess))
      .catch(error => {
        console.error('Error publishing batch', error);
      });
  }

  async stop() {
    await this.publishQueue.cancel();
  }

  private async publishBatch(batch: CandidateWithdrawalJob[], reassess: () => Promise<boolean>): Promise<void> {
    if (batch.length === 0) {
      return;
    }

    // A stale batch (a job dropped from candidates, e.g. by a re-org) was never ours to submit: return its survivors
    // to the proven pool with the budget intact. No backoff — staleness is a structural change, not a price one, so
    // the reselected batch (minus the dropped job) is ready on the next poll.
    if (await this.isBatchStale(batch)) {
      this.log.warn('Skipping batch: some jobs are no longer candidates');
      await this.deferBatch(batch);
      return;
    }

    const { l1Portal, subsidyManager } = batch[0].portal;
    const floors = this.floorsByPortal.get(portalId(l1Portal))!;
    const withdrawals = batch.map(toWithdrawalRequest);
    const args = [l1Portal.toString(), subsidyManager.toString(), withdrawals, floors] as const;
    const contract = this.options.pool.getContract();
    const account = this.options.l1TxUtils.getSenderAddress().toString();

    try {
      // Simulate first so a batch that would revert outright fails before we spend gas.
      let data: Hex;
      if (this.options.allowSkip) {
        await contract.simulate.processWithdrawalsAllowingSkip(args, { account });
        data = encodeFunctionData({ abi: PoolAbi, functionName: 'processWithdrawalsAllowingSkip', args });
      } else {
        await contract.simulate.processWithdrawals(args, { account });
        data = encodeFunctionData({ abi: PoolAbi, functionName: 'processWithdrawals', args });
      }

      // Final economic gate: a batch can sit in the queue behind other portals' submissions long enough for the
      // price to move, so re-check profitability against current prices just before spending gas. A batch that no
      // longer clears was a deliberate skip — defer it to be re-priced after the backoff.
      if (!(await reassess())) {
        this.log.warn('Skipping batch: no longer profitable at submission time');
        await this.deferBatch(batch, Date.now() + this.options.deferralBackoffMs);
        return;
      }

      await this.options.l1TxUtils.sendAndMonitorTransaction({ to: this.options.pool.address.toString(), data });
    } catch (error) {
      this.log.error(`Error publishing batch: ${error}`);
      await this.options.onError?.(error);
    }

    await this.reconcileAttemptedBatch(batch);
  }

  private async reconcileAttemptedBatch(batch: CandidateWithdrawalJob[]): Promise<void> {
    const toDelete: CandidateWithdrawalJob[] = [];
    const toUpdate: WithdrawalJob[] = [];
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
      } else {
        toUpdate.push({ ...job, status: 'retrying', retries });
      }
    }
    await this.options.store.deleteJobs(toDelete);
    await this.options.store.updateJobs(toUpdate);
  }

  // Defer a batch we declined to submit with its retry budget intact. `deferredUntil` holds it out of re-evaluation
  // until then — set for a profitability decline (re-price only once quotes could have moved), left undefined for a
  // stale batch (eligible immediately). Consumed jobs are reconciled by the manager's next poll.
  private async deferBatch(batch: CandidateWithdrawalJob[], deferredUntil?: number): Promise<void> {
    await this.options.store.updateJobs(batch.map(job => ({ ...job, status: 'proven', deferredUntil })));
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
      checkpointNumber: job.message.rewardCheckpointNumber ?? job.tx.checkpointNumber,
      messageLeafIndex: job.message.membershipWitness.leafIndex,
      pathLength: BigInt(job.message.membershipWitness.siblingPath.pathSize),
      tip: job.message.processorTip,
      policyData: job.message.policyData,
    }),
  };
}
