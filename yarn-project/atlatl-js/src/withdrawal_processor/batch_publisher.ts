import { OutboxContract } from '@aztec/ethereum/contracts';
import { L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';

import { OperationExecutorAbi, PoolAbi } from '@oxide/l1-contracts';
import { PoolContract, toRewardContextArgs } from '@oxide/l1-contracts/pool.js';

import { type Hex, encodeFunctionData } from 'viem';

import { CandidateWithdrawalJob, PortalConfig, ProvenWithdrawalJob, WithdrawalJob } from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';

// An `OperationExecutor__InsufficientPayout` revert is the wrapper's payment assertion firing: the batch was
// raced or its reward vanished. That is an economic skip, not a failure. The Pool itself enforces no reward
// minimum, so the wrapper is the only source of this signal.
const PAYMENT_REVERT_NAMES = ['OperationExecutor__InsufficientPayout'];

/** Positive-payment floor pinned into wrapped batch submissions: any payout satisfies it, zero reverts. */
export const EXECUTOR_MIN_PAYOUT = 1n;

/** Per-batch submission mode, resolved by the job manager from the effective batching policy. */
export interface BatchSubmissionOptions {
  /** Submit the Pool call directly, without the executor wrapper's payment assertion. */
  allowUnprofitable: boolean;
}

export interface BatchPublisherOptions {
  store: WithdrawalJobStore;
  pool: PoolContract;
  outbox: OutboxContract;
  portals: PortalConfig[];
  /** OperationExecutor that wrapped submissions execute through. */
  operationExecutor: EthAddress;
  l1TxUtils: L1TxUtils;
  maxRetries: number;
  deferralBackoffMs: number;
  onError?: (error: unknown) => void | Promise<void>;
  log?: Logger;
}

export class BatchPublisher {
  private publishQueue = new SerialQueue();
  private readonly log: Logger;

  constructor(private readonly options: BatchPublisherOptions) {
    this.log = options.log ?? createLogger('atlatl:batch-publisher');
  }

  start(): void {
    this.publishQueue.start();
  }

  addBatch(batch: CandidateWithdrawalJob[], opts: BatchSubmissionOptions): void {
    this.publishQueue
      .put(() => this.publishBatch(batch, opts))
      .catch(error => {
        console.error('Error publishing batch', error);
      });
  }

  async stop() {
    await this.publishQueue.cancel();
  }

  private async publishBatch(batch: CandidateWithdrawalJob[], opts: BatchSubmissionOptions): Promise<void> {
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

    const { l1Portal, subsidyManager, token } = batch[0].portal;
    const withdrawals = batch.map(toWithdrawalRequest);
    const args = [l1Portal.toString(), subsidyManager.toString(), withdrawals] as const;
    const contract = this.options.pool.getContract();
    // The Pool sees the executor as msg.sender for a wrapped submission, so the pre-flight simulation must run
    // as the same account the real call runs as.
    const account = opts.allowUnprofitable
      ? this.options.l1TxUtils.getSenderAddress().toString()
      : this.options.operationExecutor.toString();

    try {
      // Simulate first so a batch that would revert outright fails before we spend gas.
      await contract.simulate.processWithdrawals(args, { account });
      const request = buildBatchSubmission({
        pool: this.options.pool.address,
        operationExecutor: this.options.operationExecutor,
        payoutToken: token,
        args,
        allowUnprofitable: opts.allowUnprofitable,
      });

      await this.options.l1TxUtils.sendAndMonitorTransaction(request);
    } catch (error) {
      // The wrapper's payment assertion firing is a deliberate economic skip (the batch was raced, or its
      // reward vanished since selection), not a failure: defer the batch and retry it after the backoff.
      if (isPaymentRevert(error)) {
        this.log.warn('Skipping batch: the executor asserted no payment at submission time');
        await this.deferBatch(batch, Date.now() + this.options.deferralBackoffMs);
        return;
      }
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

  // Return a declined batch to the proven pool with the retry budget intact. `deferredUntil` holds it out of
  // re-evaluation until then — set for an economic decline (re-price only once quotes could have moved), left
  // undefined for a stale batch (eligible immediately).
  private async deferBatch(batch: CandidateWithdrawalJob[], deferredUntil?: number): Promise<void> {
    // A batch can be stale because a re-org dropped one of its jobs: updateJobs skips any id no longer in the store.
    const throwIfMissing = false;
    await this.options.store.updateJobs(
      batch.map(job => ({ ...job, status: 'proven', deferredUntil })),
      throwIfMissing,
    );
  }

  // A batch is stale if any of its jobs is no longer a candidate in the store (e.g. removed by a re-org).
  private async isBatchStale(batch: CandidateWithdrawalJob[]): Promise<boolean> {
    const portal = batch[0].portal;
    const candidateJobs = await this.options.store.getJobs({ portal: portal.l1Portal, statuses: ['candidate'] });
    const candidateIds = new Set(candidateJobs.map(job => job.id));
    return batch.some(job => !candidateIds.has(job.id));
  }
}

export interface BatchSubmissionParams {
  pool: EthAddress;
  operationExecutor: EthAddress;
  /** The portal underlying; the wrapper's payment assertion and sweep-to-caller run on it. */
  payoutToken: EthAddress;
  args: readonly [Hex, Hex, ReturnType<typeof toWithdrawalRequest>[]];
  allowUnprofitable: boolean;
}

/**
 * The exact L1 transaction a batch submits as. Default mode wraps the Pool call in
 * `OperationExecutor.execute(pool, data, payoutToken, 1)`: the Pool pays the executor (its msg.sender), the
 * executor asserts a positive payout and sweeps it to the signer. `allowUnprofitable` calls the Pool directly.
 * Shared with the job manager so gas is quoted on the same call that is broadcast.
 */
export function buildBatchSubmission(params: BatchSubmissionParams): { to: Hex; data: Hex } {
  const data = encodeFunctionData({
    abi: PoolAbi,
    functionName: 'processWithdrawals',
    args: params.args,
  });
  if (params.allowUnprofitable) {
    return { to: params.pool.toString() as Hex, data };
  }
  return {
    to: params.operationExecutor.toString() as Hex,
    data: encodeFunctionData({
      abi: OperationExecutorAbi,
      functionName: 'execute',
      args: [params.pool.toString() as Hex, data, params.payoutToken.toString() as Hex, EXECUTOR_MIN_PAYOUT],
    }),
  };
}

// Walk the error's cause chain for a decoded Pool floor revert or the executor's payment assertion. Viem
// includes the decoded custom error name (the PoolAbi defines these errors) in the message; check `errorName`
// too for the structured revert error.
function isPaymentRevert(error: unknown): boolean {
  for (let e: any = error; e && typeof e === 'object'; e = e.cause) {
    const text = `${e.data?.errorName ?? ''} ${e.message ?? ''}`;
    if (PAYMENT_REVERT_NAMES.some(name => text.includes(name))) {
      return true;
    }
  }
  return false;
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
