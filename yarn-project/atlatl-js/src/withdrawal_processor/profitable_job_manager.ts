import { OutboxContract } from '@aztec/ethereum/contracts';
import { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { RewardContext } from '@oxide/l1-contracts/pool.js';

import type { Hex } from 'viem';

import { poolBatchGas } from '../pool_gas_model/index.js';
import {
  BatchingPolicy,
  CandidateWithdrawalJob,
  PortalConfig,
  PriceOracle,
  ProvenWithdrawalJob,
  TransactionPolicy,
} from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';

export interface ProfitableJobManagerOptions {
  portals: PortalConfig[];
  store: WithdrawalJobStore;
  outbox: OutboxContract;
  priceOracle: PriceOracle;
  transactionPolicy: TransactionPolicy;
  defaultBatchingPolicy: BatchingPolicy;
  l1Client: ViemClient;
  intervalMs: number;
  onProfitableBatch: (jobs: CandidateWithdrawalJob[]) => void;
  onError?: (error: unknown) => void | Promise<void>;
  log?: Logger;
}

/** Evaluates stored jobs and emits profitable per-Portal batch candidates. */
export class ProfitableJobManager {
  private readonly loops: RunningPromise[] = [];
  private readonly log: Logger;

  constructor(private readonly options: ProfitableJobManagerOptions) {
    this.log = options.log ?? createLogger('atlatl:profit-manager');
  }

  start(): Promise<void> {
    if (this.loops.length > 0) {
      throw new Error('ProfitableJobManager already started');
    }
    const logger = this.options.log ?? createLogger('atlatl:profit-manager');
    for (const portal of this.options.portals) {
      const loop = new RunningPromise(() => this.pollPortal(portal), logger, this.options.intervalMs);
      loop.start();
      this.loops.push(loop);
    }
    return Promise.resolve();
  }

  async stop(): Promise<void> {
    await Promise.all(this.loops.map(loop => loop.stop()));
    this.loops.length = 0;
  }

  private async pollPortal(portal: PortalConfig): Promise<void> {
    try {
      const jobs = await this.options.store.getJobs({
        portal: portal.context.l1Portal,
        statuses: ['proven', 'candidate'],
      });
      const provenJobs = jobs.filter(job => job.status === 'proven');
      // If some jobs are candidates, wait for the publisher to publish them before evaluating the portal to create
      // another batch.
      const hasCandidates = provenJobs.length !== jobs.length;
      if (provenJobs.length > 0 && !hasCandidates) {
        await this.evaluatePortal(portal, provenJobs);
      }
    } catch (error) {
      this.log.error(`Error polling portal: ${error}`);
      if (this.options.onError) {
        await this.options.onError(error);
      } else {
        throw error;
      }
    }
  }

  private async evaluatePortal(portal: PortalConfig, jobs: ProvenWithdrawalJob[]): Promise<void> {
    const candidates: ProvenWithdrawalJob[] = [];
    const consumedJobs: ProvenWithdrawalJob[] = [];
    for (const job of jobs) {
      const consumed = await this.options.outbox.hasMessageBeenConsumedAtEpoch(job.tx.epochNumber, job.message.leafId);
      if (consumed) {
        consumedJobs.push(job);
      } else {
        candidates.push(job);
      }
    }

    await this.options.store.deleteJobs(consumedJobs);

    const profitableBatch = await this.findProfitableJobs(portal, candidates);
    if (profitableBatch.length > 0) {
      const candidateJobs: CandidateWithdrawalJob[] = profitableBatch.map(job => ({ ...job, status: 'candidate' }));
      try {
        // Throw if any jobs are missing, since a profitable batch requires all jobs to be available.
        await this.options.store.updateJobs(candidateJobs, /* throwIfMissing */ true);
        this.options.onProfitableBatch(candidateJobs);
      } catch (error: any) {
        this.log.debug(`Error updating candidate jobs: ${error}`);
      }
    }
  }

  private async findProfitableJobs(
    { context, portalGasModel, subsidyModel, policy: portalPolicy }: PortalConfig,
    candidates: ProvenWithdrawalJob[],
  ): Promise<ProvenWithdrawalJob[]> {
    const policy = {
      ...this.options.defaultBatchingPolicy,
      ...portalPolicy,
    };

    const allowingSkip = this.options.transactionPolicy.allowSkip;
    const gasPriceWei = await this.options.priceOracle.getGasCost(1n);
    const baseFeeWei = await this.options.priceOracle.getBaseFee();

    // The floors this batch will submit with — priced into the Pool call's calldata.
    const floors = { perOp: policy.minWithdrawalReward, batch: policy.minBatchReward };

    // Compute the tx gas (Pool + portal + the manager's exec gas) and the total subsidy for a set of ops.
    const quote = async (
      contexts: RewardContext[],
      processData: Hex[],
    ): Promise<{ totalGas: bigint; subsidy: bigint }> => {
      const poolGas = poolBatchGas(contexts, { allowingSkip, forProver: false, floors });
      const portalGas = await portalGasModel.batchGas(contexts, processData);
      const { subsidyManagerGas, subsidy } = await subsidyModel.quoteBatch(contexts, {
        gasPriceWei,
        baseFeeWei,
        allowingSkip,
      });
      return { totalGas: poolGas + portalGas + subsidyManagerGas, subsidy };
    };

    // Sort candidates by processor tip in descending order.
    const sorted = candidates.sort((a, b) => (b.message.processorTip > a.message.processorTip ? 1 : -1));

    // Grow the batch greedily, re-quoting on each tentative addition.
    const profitableJobs: ProvenWithdrawalJob[] = [];
    const contexts: RewardContext[] = [];
    const processData: Hex[] = [];
    let batchQuote = await quote(contexts, processData);
    for (const job of sorted) {
      const context_ = toRewardContext(job);
      const tentativeQuote = await quote([...contexts, context_], [...processData, job.processData]);
      const marginalGas = tentativeQuote.totalGas - batchQuote.totalGas;
      const marginalSubsidy =
        tentativeQuote.subsidy > batchQuote.subsidy ? tentativeQuote.subsidy - batchQuote.subsidy : 0n;

      const reward = job.message.processorTip + marginalSubsidy;
      // If the job's reward is below the minimum processor reward, skip it. A later job with a lower tip
      // may still qualify (its subsidy can differ), so keep scanning.
      if (reward < policy.minWithdrawalReward) {
        continue;
      }

      // If adding the new job would exceed the max batch gas, stop processing more jobs.
      if (tentativeQuote.totalGas > this.options.transactionPolicy.maxBatchGas) {
        break;
      }

      // If the job is not profitable at the margin, skip it.
      const profitable =
        policy.allowUnprofitable ||
        (await this.isProfitable({
          token: context.token,
          gas: marginalGas,
          reward,
          minProfit: policy.minWithdrawalProfit,
          minProfitMarginBps: policy.minWithdrawalProfitMarginBps,
        }));
      if (!profitable) {
        continue;
      }

      profitableJobs.push(job);
      contexts.push(context_);
      processData.push(job.processData);
      batchQuote = tentativeQuote;
    }

    if (profitableJobs.length === 0) {
      return [];
    }

    // Re-check profitability of the whole batch at its final quote.
    const totalTip = contexts.reduce((sum, ctx) => sum + ctx.tip, 0n);
    const isBatchProfitable =
      policy.allowUnprofitable ||
      (await this.isProfitable({
        token: context.token,
        gas: batchQuote.totalGas,
        reward: totalTip + batchQuote.subsidy,
        minProfit: policy.minBatchProfit,
        minProfitMarginBps: policy.minBatchProfitMarginBps,
      }));
    if (!isBatchProfitable) {
      return [];
    }

    // TODO: Include the prices used to compute the profit margin in the return value. Before submitting the batch,
    // double check that the prices do not change in a way that might make the batch unprofitable. Or specify the
    // minReward when submitting the batch.
    return profitableJobs;
  }

  private async isProfitable({
    token,
    gas,
    reward,
    minProfit,
    minProfitMarginBps,
  }: {
    token: EthAddress;
    gas: bigint;
    reward: bigint;
    minProfit: bigint;
    minProfitMarginBps: bigint;
  }): Promise<boolean> {
    const gasCost = await this.options.priceOracle.getGasCost(gas);
    const gasPrice = await this.options.priceOracle.getNativeTokenPrice(gasCost);
    const rewardPrice = await this.options.priceOracle.getTokenPrice(token, reward);
    const profit = rewardPrice - gasPrice;

    if (profit < minProfit) {
      return false;
    }

    return profit * 10_000n >= rewardPrice * minProfitMarginBps;
  }
}

/** The `RewardContext` the subsidy manager keys its per-op quote on, extracted from a proven job. */
function toRewardContext(job: ProvenWithdrawalJob): RewardContext {
  return {
    operationSelector: job.message.operationSelector,
    epochNumber: job.tx.epochNumber,
    checkpointNumber: job.tx.checkpointNumber,
    messageLeafIndex: job.message.membershipWitness.leafIndex,
    pathLength: BigInt(job.message.membershipWitness.siblingPath.pathSize),
    tip: job.message.processorTip,
    policyData: job.message.policyData,
  };
}
