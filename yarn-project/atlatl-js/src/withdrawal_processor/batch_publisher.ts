import { OutboxContract } from '@aztec/ethereum/contracts';
import { TimeoutError } from '@aztec/foundation/error';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';

import { OperationExecutorAbi, PoolAbi } from '@oxide/l1-contracts';
import { PoolContract, toRewardContextArgs } from '@oxide/l1-contracts/pool.js';

import { type Hex, type TransactionReceipt, encodeFunctionData, maxUint256 } from 'viem';

import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
import {
  type L1SubmissionBatchSender,
  type L1SubmissionBatcher,
  L1SubmissionType,
  enqueueL1Submission,
} from '../l1_submission_batcher.js';
import type { RelayerL1TxUtils } from '../relayer_l1_tx_utils.js';
import { EXECUTOR_MIN_PAYOUT_CALLDATA_GAS } from '../types.js';
import { CandidateWithdrawalJob, ProvenWithdrawalJob, WithdrawalJob } from './types.js';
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
  operationExecutor: EthAddress;
  priceOracle: ChainlinkPriceOracle;
  l1TxUtils: RelayerL1TxUtils;
  l1SubmissionBatcher?: L1SubmissionBatcher;
  maxRetries: number;
  allowUnprofitable: boolean;
  onError?: (error: unknown) => void | Promise<void>;
  /** Observability hook; a stale batch that was never attempted does not report. */
  onBatchReconciled?: (outcome: BatchReconciliation) => void | Promise<void>;
  log?: Logger;
}

export class BatchPublisher {
  private publishQueue = new SerialQueue();
  private readonly log: Logger;
  private readonly retryJobIds = new Set<string>();

  constructor(private readonly options: BatchPublisherOptions) {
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

    let chargeRetry = true;
    let receipt: TransactionReceipt | undefined;
    try {
      const sent = await enqueueL1Submission(this.options.l1SubmissionBatcher, this.options.l1TxUtils, {
        kind: L1SubmissionType.Withdrawal,
        retry: batch.some(job => this.retryJobIds.has(job.id)),
        submit: sender => this.#prepareAndSubmit(batch, sender),
      });
      if (!sent) {
        return;
      }
      batch.forEach(job => this.retryJobIds.delete(job.id));
      receipt = await sent.settled;
    } catch (error) {
      batch.forEach(job => this.retryJobIds.add(job.id));
      // An expired tx costs nothing: the private relay drops it rather than landing it at a loss. So this is a price
      // event, like a quote below the floor, and not a submission failure - the batch keeps its full retry budget.
      chargeRetry = !(error instanceof TimeoutError);
      if (chargeRetry) {
        this.log.error(`Error publishing batch: ${error}`);
        await this.options.onError?.(error);
      } else {
        this.log.info('Deferring batch: the tx expired before it was included, so it is re-quoted at a fresh price');
      }
    }

    await this.#reconcileAttemptedBatch(batch, chargeRetry, receipt);
  }

  async #prepareAndSubmit(batch: CandidateWithdrawalJob[], sender: L1SubmissionBatchSender) {
    // A job dropped from candidates (e.g. by a re-org) makes the batch stale: return the survivors to the proven pool.
    if (await this.#isBatchStale(batch)) {
      this.log.warn('Skipping batch: some jobs are no longer candidates');
      await this.#deferBatch(batch);
      return;
    }

    const { l1Portal, subsidyManager, token } = batch[0].portal;
    const withdrawals = batch.map(toWithdrawalRequest);
    const args = [l1Portal.toString(), subsidyManager.toString(), withdrawals] as const;
    const data = encodeFunctionData({ abi: PoolAbi, functionName: 'processWithdrawals', args });
    const gasPrice = await this.options.l1TxUtils.getGasPrice();
    // The subsidy is a function of `tx.gasprice`, so quote and estimate at the max fee the tx carries - the price
    // the `minPayout` floor below is denominated in. At the default zero price the subsidy quotes to 0.
    const [quotedPayout, estimatedGas] = await Promise.all([
      this.#quotePayout(data, token, gasPrice.maxFeePerGas),
      this.#estimateGas(data, token, gasPrice.maxFeePerGas),
    ]);
    // Non-zero `minPayout` costs extra gas so we need to manually add it here.
    const gasLimit = estimatedGas + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS;

    // Break-even for the exact tx being sent: it can never pay more than the gas limit times the max fee it
    // carries, so a payout of at least that value keeps the tx from landing at a loss.
    const minPayout = this.options.allowUnprofitable
      ? 0n
      : await this.options.priceOracle.weiToUSD(gasLimit * gasPrice.maxFeePerGas);

    if (quotedPayout < minPayout) {
      this.log.info(`Deferring batch: quoted payout ${quotedPayout} is below the accepted min payout ${minPayout}`);
      await this.#deferBatch(batch);
      return;
    }

    return await sender.sendTransactionWithGasPrice(
      { to: this.options.operationExecutor.toString(), data: this.#executeCalldata(data, token, minPayout) },
      { gasLimit },
      gasPrice,
    );
  }

  /**
   * Settle the jobs of a batch that was attempted. `chargeRetry` is false when the attempt cost nothing, which keeps
   * the survivors' retry budget intact.
   */
  async #reconcileAttemptedBatch(
    batch: CandidateWithdrawalJob[],
    chargeRetry: boolean,
    receipt?: TransactionReceipt,
  ): Promise<void> {
    const toDelete: CandidateWithdrawalJob[] = [];
    // TODO(benesjan): A withdrawal job should not ever fail if it was not already relayed so drop the `toUpdate` here
    // and declutter this file from the `chargeRetry` flag.
    const toUpdate: WithdrawalJob[] = [];
    const toDefer: CandidateWithdrawalJob[] = [];
    let failed = 0;
    for (const job of batch) {
      // Consumed withdrawals are done: hard-delete, the Outbox record is now the source of truth. This is checked
      // even for a batch that expired, since a tx can land in the window between the timeout and this reconciliation.
      if (await this.options.outbox.hasMessageBeenConsumedAtEpoch(job.tx.epochNumber, job.message.leafId)) {
        toDelete.push(job);
        continue;
      }
      if (!chargeRetry) {
        toDefer.push(job);
        continue;
      }
      // The rest were skipped (a per-op revert) or never landed: 'retrying' until the retry budget runs out.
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
    await this.#deferBatch(toDefer);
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

  /**
   * Return the batch to the proven pool with the retry budget intact. The jobs land back in the set the profit
   * manager evaluates, which backs the Portal off while that set stays the same.
   */
  async #deferBatch(batch: CandidateWithdrawalJob[]): Promise<void> {
    // updateJobs skips ids no longer in the store (e.g. dropped by a re-org).
    const throwIfMissing = false;
    await this.options.store.updateJobs(
      batch.map(job => ({ ...job, status: 'proven' })),
      throwIfMissing,
    );
  }

  /**
   * `eth_call` the exact execution with `minPayout = 0` at `gasPriceWei`; returns the payout the batch yields now.
   * The balance override keeps the priced call from being capped by what the sender can fund.
   */
  async #quotePayout(data: Hex, token: EthAddress, gasPriceWei: bigint): Promise<bigint> {
    const account = this.options.l1TxUtils.getSenderAddress().toString();
    const { result } = await this.options.l1TxUtils.client.simulateContract({
      address: this.options.operationExecutor.toString(),
      abi: OperationExecutorAbi,
      functionName: 'execute',
      args: [this.options.pool.address.toString(), data, token.toString(), 0n],
      account,
      gasPrice: gasPriceWei,
      stateOverride: [{ address: account, balance: maxUint256 }],
    });
    return result;
  }

  /**
   * Gas for the `minPayout = 0` execute, priced at `gasPriceWei` so the subsidy-release branch is in the estimate. The
   * estimate is padded by the configured gas limit buffer (20% by default).
   */
  async #estimateGas(data: Hex, token: EthAddress, gasPriceWei: bigint): Promise<bigint> {
    const account = this.options.l1TxUtils.getSenderAddress().toString();
    const estimate = await this.options.l1TxUtils.client.estimateGas({
      account,
      to: this.options.operationExecutor.toString(),
      data: this.#executeCalldata(data, token, 0n),
      gasPrice: gasPriceWei,
      stateOverride: [{ address: account, balance: maxUint256 }],
    });
    return this.options.l1TxUtils.bumpGasLimit(estimate);
  }

  #executeCalldata(data: Hex, token: EthAddress, minPayout: bigint): Hex {
    return encodeFunctionData({
      abi: OperationExecutorAbi,
      functionName: 'execute',
      args: [this.options.pool.address.toString(), data, token.toString(), minPayout],
    });
  }

  // A batch is stale if any of its jobs is no longer a candidate in the store (e.g. removed by a re-org).
  async #isBatchStale(batch: CandidateWithdrawalJob[]): Promise<boolean> {
    const portal = batch[0].portal;
    const candidateJobs = await this.options.store.getJobs({ portal: portal.l1Portal, statuses: ['candidate'] });
    const candidateIds = new Set(candidateJobs.map(job => job.id));
    return batch.some(job => !candidateIds.has(job.id));
  }
}

// TODO(benesjan): This is not a place for a utility function like this.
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
