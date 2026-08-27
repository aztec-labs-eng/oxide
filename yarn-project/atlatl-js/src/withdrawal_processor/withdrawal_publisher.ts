import { OutboxContract } from '@aztec/ethereum/contracts';
import { TimeoutError } from '@aztec/foundation/error';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';

import { PlainWithdrawalExecutorAbi } from '@oxide/l1-contracts';
import { toProcessWithdrawalRequestArgs } from '@oxide/l1-contracts/deposit_router.js';

import { type Hex, type TransactionReceipt, encodeFunctionData, maxUint256 } from 'viem';

import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
import type { QueuedL1TxUtils } from '../queued_l1_tx_utils.js';
import { EXECUTOR_MIN_PAYOUT_CALLDATA_GAS } from '../types.js';
import { CandidateWithdrawalJob, ProvenWithdrawalJob, WithdrawalJob } from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';

/** Outcome of one attempted job, reported after the store reconciliation is written. */
export interface JobReconciliation {
  /** Mined receipt of the job's tx; undefined when the send itself failed. */
  receipt?: TransactionReceipt;
  /** Jobs whose withdrawal consumed on the Outbox; they are hard-deleted from the store. */
  settled: CandidateWithdrawalJob[];
  /** Jobs returned to the retry pool. */
  retrying: number;
  /** Jobs tombstoned after exhausting their submission retries. */
  failed: number;
}

export interface WithdrawalPublisherOptions {
  store: WithdrawalJobStore;
  outbox: OutboxContract;
  plainWithdrawalExecutor: EthAddress;
  priceOracle: ChainlinkPriceOracle;
  l1TxUtils: QueuedL1TxUtils;
  maxRetries: number;
  allowUnprofitable: boolean;
  onError?: (error: unknown) => void | Promise<void>;
  /** Observability hook; a stale job that was never attempted does not report. */
  onJobReconciled?: (outcome: JobReconciliation) => void | Promise<void>;
  log?: Logger;
}

export class WithdrawalPublisher {
  private publishQueue = new SerialQueue();
  private readonly log: Logger;

  constructor(private readonly options: WithdrawalPublisherOptions) {
    this.log = options.log ?? createLogger('atlatl:withdrawal-publisher');
  }

  start(): void {
    this.publishQueue.start();
  }

  addJob(job: CandidateWithdrawalJob): void {
    this.publishQueue
      .put(() => this.publishJob(job))
      .catch(error => {
        console.error('Error publishing withdrawal job', error);
      });
  }

  async stop() {
    await this.publishQueue.cancel();
  }

  private async publishJob(job: CandidateWithdrawalJob): Promise<void> {
    // A job dropped from candidates (e.g. by a re-org) is stale: return it to the proven pool.
    if (await this.#isJobStale(job)) {
      this.log.warn('Skipping job: no longer a candidate');
      await this.#deferJob(job);
      return;
    }

    const data = toWithdrawalRequest(job);

    let chargeRetry = true;
    let receipt: TransactionReceipt | undefined;
    try {
      const gasPrice = await this.options.l1TxUtils.getGasPrice();
      const [quotedPayout, estimatedGas] = await Promise.all([
        this.#quotePayout(job, data, gasPrice.maxFeePerGas),
        this.#estimateGas(job, data, gasPrice.maxFeePerGas),
      ]);
      // Non-zero `minPayout` costs extra gas so we need to manually add it here.
      const gasLimit = estimatedGas + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS;

      // Break-even for the exact tx being sent: it can never pay more than the gas limit times the max fee it
      // carries, so a payout of at least that value keeps the tx from landing at a loss.
      const minPayout = this.options.allowUnprofitable
        ? 0n
        : await this.options.priceOracle.weiToUSD(gasLimit * gasPrice.maxFeePerGas);

      if (quotedPayout < minPayout) {
        this.log.info(`Deferring job: quoted payout ${quotedPayout} is below the accepted min payout ${minPayout}`);
        await this.#deferJob(job);
        return;
      }

      const { settled } = await this.options.l1TxUtils.sendTransactionWithGasPrice(
        { to: this.options.plainWithdrawalExecutor.toString(), data: this.#executeCalldata(job, data, minPayout) },
        { gasLimit },
        gasPrice,
      );
      receipt = await settled;
    } catch (error) {
      // An expired tx costs nothing: the private relay drops it rather than landing it at a loss. So this is a price
      // event, like a quote below the floor, and not a submission failure - the job keeps its full retry budget.
      chargeRetry = !(error instanceof TimeoutError);
      if (chargeRetry) {
        this.log.error(`Error publishing withdrawal job: ${error}`);
        await this.options.onError?.(error);
      } else {
        this.log.info('Deferring job: the tx expired before it was included, so it is re-quoted at a fresh price');
      }
    }

    await this.#reconcileAttemptedJob(job, chargeRetry, receipt);
  }

  /**
   * Settle a job that was attempted. `chargeRetry` is false when the attempt cost nothing, which keeps the job's
   * retry budget intact.
   */
  async #reconcileAttemptedJob(
    job: CandidateWithdrawalJob,
    chargeRetry: boolean,
    receipt?: TransactionReceipt,
  ): Promise<void> {
    const toDelete: CandidateWithdrawalJob[] = [];
    const toUpdate: WithdrawalJob[] = [];
    const toDefer: CandidateWithdrawalJob[] = [];
    let failed = 0;
    // A consumed withdrawal is done: hard-delete, the Outbox record is now the source of truth. This is checked
    // even for a tx that expired, since it can land in the window between the timeout and this reconciliation.
    if (await this.options.outbox.hasMessageBeenConsumedAtEpoch(job.tx.epochNumber, job.message.leafId)) {
      toDelete.push(job);
    } else if (!chargeRetry) {
      toDefer.push(job);
    } else {
      // The job never landed: 'retrying' until the retry budget runs out.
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
    for (const deferred of toDefer) {
      await this.#deferJob(deferred);
    }
    try {
      await this.options.onJobReconciled?.({
        receipt,
        settled: toDelete,
        retrying: toUpdate.length - failed,
        failed,
      });
    } catch (error) {
      // The hook is observability-only; it must not fail the publish queue.
      this.log.error(`Error in onJobReconciled hook: ${error}`);
    }
  }

  /**
   * Return the job to the proven pool with the retry budget intact. It lands back in the set the profit
   * manager evaluates, which backs the Portal off while that set stays the same.
   */
  async #deferJob(job: CandidateWithdrawalJob): Promise<void> {
    // updateJobs skips ids no longer in the store (e.g. dropped by a re-org).
    const throwIfMissing = false;
    await this.options.store.updateJobs([{ ...job, status: 'proven' }], throwIfMissing);
  }

  /**
   * `eth_call` the exact execution with `minPayout = 0`; returns the payout the job yields now. The balance
   * override keeps the call from being capped by what the sender can fund.
   */
  async #quotePayout(
    job: CandidateWithdrawalJob,
    request: ReturnType<typeof toWithdrawalRequest>,
    gasPrice: bigint,
  ): Promise<bigint> {
    const account = this.options.l1TxUtils.getSenderAddress().toString();
    const { result } = await this.options.l1TxUtils.client.simulateContract({
      address: this.options.plainWithdrawalExecutor.toString(),
      abi: PlainWithdrawalExecutorAbi,
      functionName: 'execute',
      args: [job.portal.l1Portal.toString(), request, job.portal.subsidyManager.toString(), 0n],
      account,
      gasPrice,
      stateOverride: [{ address: account, balance: maxUint256 }],
    });
    return result;
  }

  /**
   * Gas for the `minPayout = 0` execute. The estimate is padded by the configured gas limit buffer (20% by default).
   */
  async #estimateGas(
    job: CandidateWithdrawalJob,
    request: ReturnType<typeof toWithdrawalRequest>,
    gasPrice: bigint,
  ): Promise<bigint> {
    const account = this.options.l1TxUtils.getSenderAddress().toString();
    const estimate = await this.options.l1TxUtils.client.estimateGas({
      account,
      to: this.options.plainWithdrawalExecutor.toString(),
      data: this.#executeCalldata(job, request, 0n),
      gasPrice,
      stateOverride: [{ address: account, balance: maxUint256 }],
    });
    return this.options.l1TxUtils.bumpGasLimit(estimate);
  }

  #executeCalldata(
    job: CandidateWithdrawalJob,
    request: ReturnType<typeof toWithdrawalRequest>,
    minPayout: bigint,
  ): Hex {
    return encodeFunctionData({
      abi: PlainWithdrawalExecutorAbi,
      functionName: 'execute',
      args: [job.portal.l1Portal.toString(), request, job.portal.subsidyManager.toString(), minPayout],
    });
  }

  // A job is stale if it is no longer a candidate in the store (e.g. removed by a re-org).
  async #isJobStale(job: CandidateWithdrawalJob): Promise<boolean> {
    const candidateJobs = await this.options.store.getJobs({ portal: job.portal.l1Portal, statuses: ['candidate'] });
    return !candidateJobs.some(candidate => candidate.id === job.id);
  }
}

// TODO(benesjan): This is not a place for a utility function like this.
export function toWithdrawalRequest(job: ProvenWithdrawalJob | CandidateWithdrawalJob) {
  return toProcessWithdrawalRequestArgs({
    args: job.processArgs!,
  });
}
