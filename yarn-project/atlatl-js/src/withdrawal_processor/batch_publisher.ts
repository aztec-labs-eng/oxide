import { OutboxContract } from '@aztec/ethereum/contracts';
import { type L1TxRequest, L1TxUtils } from '@aztec/ethereum/l1-tx-utils';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';

import { OperationExecutorAbi, PoolAbi } from '@oxide/l1-contracts';
import { PoolContract, toRewardContextArgs } from '@oxide/l1-contracts/pool.js';

import { type Hex, encodeFunctionData } from 'viem';

import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
import { QueuedL1TxUtils } from '../queued_l1_tx_utils.js';
import { computeSafeGasPriceWei } from '../subsidy_model.js';
import { EXECUTOR_MIN_PAYOUT_CALLDATA_GAS } from '../types.js';
import { CandidateWithdrawalJob, PortalConfig, ProvenWithdrawalJob, WithdrawalJob, portalId } from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';

export interface BatchPublisherOptions {
  store: WithdrawalJobStore;
  pool: PoolContract;
  outbox: OutboxContract;
  operationExecutor: EthAddress;
  priceOracle: ChainlinkPriceOracle;
  portals: PortalConfig[];
  l1TxUtils: L1TxUtils;
  maxRetries: number;
  allowUnprofitable: boolean;
  onError?: (error: unknown) => void | Promise<void>;
  log?: Logger;
}

interface BatchGasPrice {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  /** Unraised network estimate, used to price the executor floor. */
  networkMaxFeePerGas: bigint;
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
      // A zero-floor quote screens reverts and returns the payout (tips + subsidy) the batch realizes right now.
      // The quote, the gas price and the zero-floor gas estimate do not depend on each other, so they run in parallel.
      const [quotedPayout, gasPrice, estimatedGas] = await Promise.all([
        this.#quotePayout(data, token),
        this.#resolveGasPrice(l1Portal),
        this.options.l1TxUtils.estimateGas(this.options.l1TxUtils.getSenderAddress().toString(), {
          to: this.options.operationExecutor.toString(),
          data: this.#executeCalldata(data, token, 0n),
        }),
      ]);
      // Raise the estimate to cover the floor the sent transaction carries, so the floor below is the break-even
      // of that exact transaction and not of the zero-floor one that was estimated.
      const gasLimit = estimatedGas + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS;

      // Min accepted payout is set to break even floor.
      const minPayout = this.options.allowUnprofitable
        ? 0n
        : await this.options.priceOracle.ethToUSD(gasLimit * gasPrice.networkMaxFeePerGas);

      if (quotedPayout < minPayout) {
        this.log.info(`Deferring batch: quoted payout ${quotedPayout} is below the accepted min payout ${minPayout}`);
        await this.#deferBatchForUnprofitability(batch);
        return;
      }

      await this.#send(
        { to: this.options.operationExecutor.toString(), data: this.#executeCalldata(data, token, minPayout) },
        gasLimit,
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

  /** `eth_call` the exact execution with a zero floor; returns the payout the batch yields now. */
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
   * The network gas estimate raised to the subsidy model's reimbursement ceiling, with the priority fee clamped to
   * the model's tip cap. The unraised estimate rides along for floor pricing.
   */
  async #resolveGasPrice(l1Portal: EthAddress): Promise<BatchGasPrice> {
    const subsidyModel = this.subsidyModelByPortal.get(portalId(l1Portal));
    const network = await this.options.l1TxUtils.getGasPrice();
    const maxFeePerGas = computeSafeGasPriceWei({
      networkGasPriceWei: network.maxFeePerGas,
      maxGasPriceWei: await subsidyModel?.getMaxGasPriceWei?.(),
    });
    const tipCap = await subsidyModel?.getMaxPriorityFeeWei?.();
    const maxPriorityFeePerGas =
      tipCap !== undefined && tipCap < network.maxPriorityFeePerGas ? tipCap : network.maxPriorityFeePerGas;
    return { maxFeePerGas, maxPriorityFeePerGas, networkMaxFeePerGas: network.maxFeePerGas };
  }

  /**
   * Send with the gas limit pinned to the zero-floor estimate, raised by {@link EXECUTOR_MIN_PAYOUT_CALLDATA_GAS}
   * for the non-zero floor this transaction carries. The estimate must run with a zero floor because a starved batch
   * settles nothing, pays no reward, and would revert on a non-zero floor instead of landing empty (see
   * `PoolContract.processWithdrawals`).
   */
  async #send(request: L1TxRequest, gasLimit: bigint, gasPrice: BatchGasPrice): Promise<void> {
    const { l1TxUtils } = this.options;
    if (!(l1TxUtils instanceof QueuedL1TxUtils)) {
      await l1TxUtils.sendAndMonitorTransaction(request, { gasLimit });
      return;
    }
    await l1TxUtils.sendAndMonitorTransactionWithGasPrice(
      request,
      { gasLimit },
      {
        maxFeePerGas: gasPrice.maxFeePerGas,
        maxPriorityFeePerGas: gasPrice.maxPriorityFeePerGas,
      },
    );
  }

  // A batch is stale if any of its jobs is no longer a candidate in the store (e.g. removed by a re-org).
  async #isBatchStale(batch: CandidateWithdrawalJob[]): Promise<boolean> {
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
