import { OutboxContract } from '@aztec/ethereum/contracts';
import { TimeoutError } from '@aztec/foundation/error';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';

import { OperationExecutorAbi } from '@oxide/l1-contracts';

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
import {
  CandidateWithdrawalJob,
  PortalConfig,
  ProvenWithdrawalJob,
  WithdrawalJob,
  WithdrawalPolicy,
  omitUndefined,
} from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';

export interface JobReconciliation {
  receipt?: TransactionReceipt;
  settled: CandidateWithdrawalJob[];
  retrying: number;
  failed: number;
}

export interface WithdrawalPublisherOptions {
  store: WithdrawalJobStore;
  portals: PortalConfig[];
  defaultWithdrawalPolicy: WithdrawalPolicy;
  outbox: OutboxContract;
  operationExecutor: EthAddress;
  priceOracle: ChainlinkPriceOracle;
  l1TxUtils: RelayerL1TxUtils;
  l1SubmissionBatcher?: L1SubmissionBatcher;
  maxRetries: number;
  allowUnprofitable: boolean;
  onError?: (error: unknown) => void | Promise<void>;
  onJobReconciled?: (outcome: JobReconciliation) => void | Promise<void>;
  log?: Logger;
}

export class WithdrawalPublisher {
  private readonly publishQueue = new SerialQueue();
  private readonly log: Logger;
  private readonly retryJobIds = new Set<string>();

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
        this.log.error(`Error publishing withdrawal job: ${error}`);
      });
  }

  async stop(): Promise<void> {
    await this.publishQueue.cancel();
  }

  private async publishJob(job: CandidateWithdrawalJob): Promise<void> {
    let chargeRetry = true;
    let receipt: TransactionReceipt | undefined;
    try {
      const sent = await enqueueL1Submission(this.options.l1SubmissionBatcher, this.options.l1TxUtils, {
        kind: L1SubmissionType.Withdrawal,
        retry: this.retryJobIds.has(job.id),
        submit: sender => this.#prepareAndSubmit(job, sender),
      });
      if (!sent) {
        return;
      }
      this.retryJobIds.delete(job.id);
      receipt = await sent.settled;
    } catch (error) {
      this.retryJobIds.add(job.id);
      chargeRetry = !(error instanceof TimeoutError);
      if (chargeRetry) {
        this.log.error(`Error publishing withdrawal job: ${error}`);
        await this.options.onError?.(error);
      } else {
        this.log.info('Deferring withdrawal because its transaction expired before inclusion');
      }
    }

    await this.#reconcileAttemptedJob(job, chargeRetry, receipt);
  }

  async #prepareAndSubmit(job: CandidateWithdrawalJob, sender: L1SubmissionBatchSender) {
    if (await this.#isJobStale(job)) {
      this.log.warn('Skipping stale withdrawal job');
      await this.#deferJob(job);
      return;
    }

    const relayData = this.#relayCalldata(job);
    const gasPrice = await this.options.l1TxUtils.getGasPrice();
    const [quotedPayout, estimatedGas] = await Promise.all([
      this.#quotePayout(job, relayData, gasPrice.maxFeePerGas),
      this.#estimateGas(job, relayData, gasPrice.maxFeePerGas),
    ]);
    const gasLimit = estimatedGas + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS;
    const gasCost = this.options.allowUnprofitable
      ? 0n
      : await this.options.priceOracle.weiToUSD(gasLimit * gasPrice.maxFeePerGas);
    const minPayout = this.#requiredPayout(job, gasCost);

    if (quotedPayout < minPayout) {
      this.log.info(`Deferring withdrawal: payout ${quotedPayout} is below minimum ${minPayout}`);
      await this.#deferJob(job);
      return;
    }

    return await sender.sendTransactionWithGasPrice(
      {
        to: this.options.operationExecutor.toString(),
        data: this.#executeCalldata(job, relayData, minPayout),
      },
      { gasLimit },
      gasPrice,
    );
  }

  #requiredPayout(job: CandidateWithdrawalJob, gasCost: bigint): bigint {
    if (this.options.allowUnprofitable) {
      return job.message.relayerTip;
    }
    const portal = this.options.portals.find(candidate => candidate.context.l1Portal.equals(job.portal.l1Portal));
    const policy = { ...this.options.defaultWithdrawalPolicy, ...omitUndefined(portal?.policy ?? {}) };
    const profitFloor = gasCost + policy.minWithdrawalProfit;
    const marginFloor =
      policy.minWithdrawalProfitMarginBps === 0n
        ? 0n
        : ceilDiv(gasCost * 10_000n, 10_000n - policy.minWithdrawalProfitMarginBps);
    return maxBigInt(job.message.relayerTip, profitFloor, marginFloor);
  }

  async #reconcileAttemptedJob(
    job: CandidateWithdrawalJob,
    chargeRetry: boolean,
    receipt?: TransactionReceipt,
  ): Promise<void> {
    const settled: CandidateWithdrawalJob[] = [];
    const updates: WithdrawalJob[] = [];
    let failed = 0;

    if (await this.options.outbox.hasMessageBeenConsumedAtEpoch(job.tx.epochNumber, job.message.leafId)) {
      settled.push(job);
      await this.options.store.deleteJobs(settled);
    } else if (!chargeRetry) {
      await this.#deferJob(job);
    } else {
      const retries = job.retries + 1;
      if (retries > this.options.maxRetries) {
        const failureReason = `after ${job.retries} submission retries`;
        const error = new Error(`Failing job ${job.id}: ${failureReason}`);
        this.log.error(error.message);
        await this.options.onError?.(error);
        updates.push({ ...job, status: 'failed', failureReason });
        failed = 1;
      } else {
        updates.push({ ...job, status: 'retrying', retries });
      }
      await this.options.store.updateJobs(updates);
    }

    try {
      await this.options.onJobReconciled?.({
        receipt,
        settled,
        retrying: updates.length - failed,
        failed,
      });
    } catch (error) {
      this.log.error(`Error in onJobReconciled hook: ${error}`);
    }
  }

  async #deferJob(job: CandidateWithdrawalJob): Promise<void> {
    await this.options.store.updateJobs([{ ...job, status: 'proven' }], false);
  }

  async #quotePayout(job: CandidateWithdrawalJob, relayData: Hex, gasPriceWei: bigint): Promise<bigint> {
    const account = this.options.l1TxUtils.getSenderAddress().toString();
    const { result } = await this.options.l1TxUtils.client.simulateContract({
      address: this.options.operationExecutor.toString(),
      abi: OperationExecutorAbi,
      functionName: 'execute',
      args: [job.portal.l1Portal.toString(), relayData, job.portal.token.toString(), 0n],
      account,
      gasPrice: gasPriceWei,
      stateOverride: [{ address: account, balance: maxUint256 }],
    });
    return result;
  }

  async #estimateGas(job: CandidateWithdrawalJob, relayData: Hex, gasPriceWei: bigint): Promise<bigint> {
    const account = this.options.l1TxUtils.getSenderAddress().toString();
    const estimate = await this.options.l1TxUtils.client.estimateGas({
      account,
      to: this.options.operationExecutor.toString(),
      data: this.#executeCalldata(job, relayData, 0n),
      gasPrice: gasPriceWei,
      stateOverride: [{ address: account, balance: maxUint256 }],
    });
    return this.options.l1TxUtils.bumpGasLimit(estimate);
  }

  #relayCalldata(job: ProvenWithdrawalJob | CandidateWithdrawalJob): Hex {
    return job.portalCalldata;
  }

  #executeCalldata(job: CandidateWithdrawalJob, relayData: Hex, minPayout: bigint): Hex {
    return encodeFunctionData({
      abi: OperationExecutorAbi,
      functionName: 'execute',
      args: [job.portal.l1Portal.toString(), relayData, job.portal.token.toString(), minPayout],
    });
  }

  async #isJobStale(job: CandidateWithdrawalJob): Promise<boolean> {
    const candidates = await this.options.store.getJobs({ portal: job.portal.l1Portal, statuses: ['candidate'] });
    return !candidates.some(candidate => candidate.id === job.id);
  }
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new Error('Withdrawal profit margin must be less than 10,000 basis points.');
  }
  return (numerator + denominator - 1n) / denominator;
}

function maxBigInt(...values: bigint[]): bigint {
  return values.reduce((largest, value) => (value > largest ? value : largest));
}
