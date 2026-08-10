import { OutboxContract } from '@aztec/ethereum/contracts';
import type { GasPrice } from '@aztec/ethereum/l1-tx-utils';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';

import { OperationExecutorAbi, PoolAbi } from '@oxide/l1-contracts';
import { PoolContract, toRewardContextArgs } from '@oxide/l1-contracts/pool.js';

import { type Hex, encodeFunctionData } from 'viem';

import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
import type { QueuedL1TxUtils } from '../queued_l1_tx_utils.js';
import { EXECUTOR_MIN_PAYOUT_CALLDATA_GAS } from '../types.js';
import { CandidateWithdrawalJob, ProvenWithdrawalJob, WithdrawalJob } from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';

export interface BatchPublisherOptions {
  store: WithdrawalJobStore;
  pool: PoolContract;
  outbox: OutboxContract;
  operationExecutor: EthAddress;
  priceOracle: ChainlinkPriceOracle;
  /** The highest priority fee (wei) reimbursed by the subsidy. */
  getMaxReimbursedPriorityFeeWei: () => Promise<bigint>;
  l1TxUtils: QueuedL1TxUtils;
  maxRetries: number;
  allowUnprofitable: boolean;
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

    // A job dropped from candidates (e.g. by a re-org) makes the batch stale: return the survivors to the proven pool.
    if (await this.#isBatchStale(batch)) {
      this.log.warn('Skipping batch: some jobs are no longer candidates');
      await this.#deferBatchForUnprofitability(batch);
      return;
    }

    const { l1Portal, subsidyManager, token } = batch[0].portal;
    const withdrawals = batch.map(toWithdrawalRequest);
    const args = [l1Portal.toString(), subsidyManager.toString(), withdrawals] as const;
    const data = encodeFunctionData({ abi: PoolAbi, functionName: 'processWithdrawals', args });

    try {
      // Get the batch payout, gas price and estimate gas limit
      const [quotedPayout, gasPrice, estimatedGas] = await Promise.all([
        this.#quotePayout(data, token),
        this.#resolveGasPrice(),
        this.options.l1TxUtils.estimateGas(this.options.l1TxUtils.getSenderAddress().toString(), {
          to: this.options.operationExecutor.toString(),
          data: this.#executeCalldata(data, token, 0n),
        }),
      ]);
      // Non-zero `minPayout` costs extra gas so we need to manually add it here.
      const gasLimit = estimatedGas + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS;

      // Break-even for the exact tx being sent: it can never pay more than the gas limit times the max fee it
      // carries, so a payout of at least that value keeps the tx from landing at a loss.
      const minPayout = this.options.allowUnprofitable
        ? 0n
        : await this.options.priceOracle.ethToUSD(gasLimit * gasPrice.maxFeePerGas);

      if (quotedPayout < minPayout) {
        this.log.info(`Deferring batch: quoted payout ${quotedPayout} is below the accepted min payout ${minPayout}`);
        await this.#deferBatchForUnprofitability(batch);
        return;
      }

      await this.options.l1TxUtils.sendAndMonitorTransactionWithGasPrice(
        { to: this.options.operationExecutor.toString(), data: this.#executeCalldata(data, token, minPayout) },
        { gasLimit },
        gasPrice,
      );
    } catch (error) {
      this.log.error(`Error publishing batch: ${error}`);
      await this.options.onError?.(error);
    }

    await this.#reconcileAttemptedBatch(batch);
  }

  async #reconcileAttemptedBatch(batch: CandidateWithdrawalJob[]): Promise<void> {
    const toDelete: CandidateWithdrawalJob[] = [];
    const toUpdate: WithdrawalJob[] = [];
    for (const job of batch) {
      // Consumed withdrawals are done: hard-delete, the Outbox record is now the source of truth.
      if (await this.options.outbox.hasMessageBeenConsumedAtEpoch(job.tx.epochNumber, job.message.leafId)) {
        toDelete.push(job);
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
      } else {
        toUpdate.push({ ...job, status: 'retrying', retries });
      }
    }
    await this.options.store.deleteJobs(toDelete);
    await this.options.store.updateJobs(toUpdate);
  }

  /** Return the batch to the proven pool with the retry budget intact; the jobs are eligible again next poll. */
  async #deferBatchForUnprofitability(batch: CandidateWithdrawalJob[]): Promise<void> {
    // updateJobs skips ids no longer in the store (e.g. dropped by a re-org).
    const throwIfMissing = false;
    await this.options.store.updateJobs(
      batch.map(job => ({ ...job, status: 'proven', deferredUntil: undefined })),
      throwIfMissing,
    );
  }

  /** `eth_call` the exact execution with `minPayout = 0`; returns the payout the batch yields now. */
  async #quotePayout(data: Hex, token: EthAddress): Promise<bigint> {
    const { result } = await this.options.l1TxUtils.client.simulateContract({
      address: this.options.operationExecutor.toString(),
      abi: OperationExecutorAbi,
      functionName: 'execute',
      args: [this.options.pool.address.toString(), data, token.toString(), 0n],
      account: this.options.l1TxUtils.getSenderAddress().toString(),
    });
    return result;
  }

  #executeCalldata(data: Hex, token: EthAddress, minPayout: bigint): Hex {
    return encodeFunctionData({
      abi: OperationExecutorAbi,
      functionName: 'execute',
      args: [this.options.pool.address.toString(), data, token.toString(), minPayout],
    });
  }

  /**
   * The network gas estimate, with the priority fee clamped down to the highest one that gets reimbursed. A priority
   * fee above that is not reimbursed, so bidding it is pure cost. The estimate itself is never raised: the executor
   * `minPayout` is priced off it, so a raise would only widen the payout a batch must clear.
   * 
   * TODO(benesjan): GasPrice is a terrble name here. Updte it once
   * https://github.com/AztecProtocol/aztec-packages/pull/25152 is hopefully merged.
   * 
   * TODO(benesjan): Isn't fiddling with the priority fee a complexity with no real gain? I don't think it fluctuates
   * much. Can't we have the max be simply a constant?
   */
  async #resolveGasPrice(): Promise<GasPrice> {
    const { maxFeePerGas, maxPriorityFeePerGas } = await this.options.l1TxUtils.getGasPrice();
    const priorityFeeCap = await this.options.getMaxReimbursedPriorityFeeWei();
    return {
      maxFeePerGas,
      maxPriorityFeePerGas: priorityFeeCap < maxPriorityFeePerGas ? priorityFeeCap : maxPriorityFeePerGas,
    };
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
