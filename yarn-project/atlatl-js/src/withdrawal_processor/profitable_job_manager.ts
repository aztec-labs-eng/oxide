import { OutboxContract } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { PoolContract, RewardContext } from '@oxide/l1-contracts/pool.js';

import { selectProfitableBatch } from '../batch_selection.js';
import { toWithdrawalRequest } from './batch_publisher.js';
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
  pool: PoolContract;
  senderAddress: EthAddress;
  priceOracle: PriceOracle;
  transactionPolicy: TransactionPolicy;
  defaultBatchingPolicy: BatchingPolicy;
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

    if (candidates.length === 0) {
      return;
    }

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
    { context, subsidyModel, policy: portalPolicy }: PortalConfig,
    candidates: ProvenWithdrawalJob[],
  ): Promise<ProvenWithdrawalJob[]> {
    const policy = {
      ...this.options.defaultBatchingPolicy,
      ...portalPolicy,
    };

    const allowingSkip = this.options.transactionPolicy.allowSkip;
    const gasPriceWei = await this.options.priceOracle.getGasCost(1n);
    const floors = { perOp: policy.minWithdrawalReward, batch: policy.minBatchReward };
    const poolContract = this.options.pool.getContract();
    const account = this.options.senderAddress.toString();

    // Get tx gas from simulating the Pool call; get subsidy from the manager.
    const quote = async (jobs: readonly ProvenWithdrawalJob[]): Promise<{ totalGas: bigint; subsidy: bigint }> => {
      if (jobs.length === 0) {
        return { totalGas: 0n, subsidy: 0n };
      }
      const contexts = jobs.map(toRewardContext);
      const { subsidy } = await subsidyModel.quoteBatch(contexts, { gasPriceWei, allowingSkip });
      const args = [
        context.l1Portal.toString(),
        context.subsidyManager.toString(),
        jobs.map(toWithdrawalRequest),
        floors,
      ] as const;
      const totalGas = allowingSkip
        ? await poolContract.estimateGas.processWithdrawalsAllowingSkip(args, { account })
        : await poolContract.estimateGas.processWithdrawals(args, { account });
      return { totalGas, subsidy };
    };

    const isBatchProfitable = (gas: bigint, reward: bigint): Promise<boolean> =>
      policy.allowUnprofitable
        ? Promise.resolve(true)
        : this.isProfitable({
            token: context.token,
            gas,
            reward,
            minProfit: policy.minBatchProfit,
            minProfitMarginBps: policy.minBatchProfitMarginBps,
          });

    // TODO: Include the prices used to compute the profit margin in the return value. Before submitting the batch,
    // double check that the prices do not change in a way that might make the batch unprofitable. Or specify the
    // minReward when submitting the batch.
    return selectProfitableBatch(candidates, quote, {
      tipOf: job => job.message.processorTip,
      maxItemsPerBatch: policy.maxItemsPerBatch,
      maxBatchGas: this.options.transactionPolicy.maxBatchGas,
      isBatchProfitable,
    });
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

function toRewardContext(job: ProvenWithdrawalJob): RewardContext {
  return {
    operationSelector: job.message.operationSelector,
    epochNumber: job.tx.epochNumber,
    checkpointNumber: job.message.rewardCheckpointNumber ?? job.tx.checkpointNumber,
    messageLeafIndex: job.message.membershipWitness.leafIndex,
    pathLength: BigInt(job.message.membershipWitness.siblingPath.pathSize),
    tip: job.message.processorTip,
    policyData: job.message.policyData,
  };
}
