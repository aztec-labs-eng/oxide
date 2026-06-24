import { OutboxContract } from '@aztec/ethereum/contracts';
import { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { SubsidyManagerContract } from '@oxide/l1-contracts/subsidy_manager.js';

import {
  CandidateWithdrawalJob,
  PoolGasModel,
  PortalConfig,
  PriceOracle,
  ProvenWithdrawalJob,
  TransactionPolicy,
  portalId,
} from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';

export interface ProfitableJobManagerOptions {
  portals: PortalConfig[];
  store: WithdrawalJobStore;
  outbox: OutboxContract;
  priceOracle: PriceOracle;
  poolGasModel: PoolGasModel;
  transactionPolicy: TransactionPolicy;
  l1Client: ViemClient;
  intervalMs: number;
  defaultMinBatchProfit: bigint;
  defaultMinProfitMarginBps: bigint;
  defaultMinProcessorReward: bigint;
  onProfitableBatch: (jobs: CandidateWithdrawalJob[]) => void;
  onError?: (error: unknown) => void | Promise<void>;
  log?: Logger;
}

/** Evaluates stored jobs and emits profitable per-Portal batch candidates. */
export class ProfitableJobManager {
  private readonly loops: RunningPromise[] = [];
  private readonly subsidyManagers = new Map<string, SubsidyManagerContract>();
  private readonly baseBatchGasOverhead: bigint;
  private readonly perWithdrawalGasOverhead: bigint;
  private readonly log: Logger;

  constructor(private readonly options: ProfitableJobManagerOptions) {
    this.baseBatchGasOverhead = options.transactionPolicy.allowSkip
      ? options.poolGasModel.baseBatchGasAllowingSkip
      : options.poolGasModel.baseBatchGas;
    this.perWithdrawalGasOverhead = options.transactionPolicy.allowSkip
      ? options.poolGasModel.perWithdrawalGasAllowingSkip
      : options.poolGasModel.perWithdrawalGas;

    for (const portal of options.portals) {
      this.subsidyManagers.set(
        portalId(portal.context.l1Portal),
        new SubsidyManagerContract(options.l1Client, portal.context.subsidyManager),
      );
    }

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
    { context, gasModel, policy }: PortalConfig,
    candidates: ProvenWithdrawalJob[],
  ): Promise<ProvenWithdrawalJob[]> {
    const perWithdrawalGas = this.perWithdrawalGasOverhead + gasModel.subsidyGas;
    const minProcessorReward = policy?.minProcessorReward ?? this.options.defaultMinProcessorReward;
    const minProfitMarginBps = policy?.minProfitMarginBps ?? this.options.defaultMinProfitMarginBps;
    const minBatchProfit = policy?.minBatchProfit ?? this.options.defaultMinBatchProfit;
    const applyFixedGases = ({ gas, subsidy, reward }: { gas: bigint; subsidy: bigint; reward: bigint }) => {
      let withFixed = gas + this.baseBatchGasOverhead;
      if (subsidy > 0n) {
        withFixed += gasModel.subsideReleaseFundsGas;
      }
      if (reward > subsidy) {
        withFixed += gasModel.releaseFundsGas;
      }
      return withFixed;
    };

    // Sort candidates by processor tip in descending order.
    const sorted = candidates.sort((a, b) => (b.message.processorTip > a.message.processorTip ? 1 : -1));

    const profitableJobs: ProvenWithdrawalJob[] = [];
    let accumulated = {
      subsidy: 0n,
      reward: 0n,
      gas: 0n,
    };
    for (const job of sorted) {
      const tmp = { ...accumulated };

      const operationGas = gasModel.operations.get(job.message.operationSelector);
      if (operationGas === undefined) {
        throw new Error(
          `Undefined gas for operation selector: ${job.message.operationSelector}. Portal: ${context.l1Portal}`,
        );
      }
      const gas = perWithdrawalGas + operationGas;
      tmp.gas += gas;

      const subsidy = await this.computeSubsidy(job, accumulated.subsidy);
      tmp.subsidy += subsidy;

      const reward = job.message.processorTip + subsidy;
      // If the job's reward is below the minimum processor reward, skip it.
      if (reward < minProcessorReward) {
        // Even though the next job has a lower processor tip, but the subsidy might be higher, so we continue to
        // process the next job.
        continue;
      }
      tmp.reward += reward;

      // If adding the new job will exceed the max batch gas, stop processing more jobs.
      if (applyFixedGases(tmp) > this.options.transactionPolicy.maxBatchGas) {
        break;
      }

      // If the job is not profitable, skip it.
      const profitable = await this.isProfitable({
        token: context.token,
        gas,
        reward,
        minProfit: 0n,
        minProfitMarginBps,
      });
      if (!profitable) {
        continue;
      }

      // If profitable, add the job to the batch.
      profitableJobs.push(job);
      accumulated = tmp;
    }

    // Add the other fixed gases to the total gas and check if the batch is still profitable.
    const isBatchProfitable = await this.isProfitable({
      token: context.token,
      gas: applyFixedGases(accumulated),
      reward: accumulated.reward,
      minProfit: minBatchProfit,
      minProfitMarginBps,
    });
    if (!isBatchProfitable) {
      return [];
    }

    return profitableJobs;
  }

  private async computeSubsidy(job: ProvenWithdrawalJob, runningSubsidy: bigint): Promise<bigint> {
    const subsidyManager = this.subsidyManagers.get(portalId(job.portal.l1Portal))!;
    const rewardContext = {
      operationSelector: job.message.operationSelector,
      epochNumber: job.tx.epochNumber,
      checkpointNumber: job.tx.checkpointNumber,
      messageLeafIndex: job.message.membershipWitness.leafIndex,
      tip: job.message.processorTip,
    };
    return await subsidyManager.withdrawalSubsidy(job.portal.l1Portal, rewardContext, runningSubsidy);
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
