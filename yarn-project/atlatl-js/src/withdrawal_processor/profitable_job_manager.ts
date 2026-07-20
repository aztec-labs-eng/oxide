import { OutboxContract } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { PoolContract, RewardContext } from '@oxide/l1-contracts/pool.js';

import { selectProfitableBatch } from '../batch_selection.js';
import { computeSafeGasPriceWei } from '../subsidy_model.js';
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
  onProfitableBatch: (jobs: CandidateWithdrawalJob[], reassess: () => Promise<boolean>) => void;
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

    const { batch, reassess } = await this.findProfitableJobs(portal, candidates);
    if (batch.length > 0) {
      const candidateJobs: CandidateWithdrawalJob[] = batch.map(job => ({ ...job, status: 'candidate' }));
      try {
        // Throw if any jobs are missing, since a profitable batch requires all jobs to be available.
        await this.options.store.updateJobs(candidateJobs, /* throwIfMissing */ true);
        this.options.onProfitableBatch(candidateJobs, reassess);
      } catch (error: any) {
        this.log.debug(`Error updating candidate jobs: ${error}`);
      }
    }
  }

  private async findProfitableJobs(
    { context, subsidyModel, policy: portalPolicy }: PortalConfig,
    candidates: ProvenWithdrawalJob[],
  ): Promise<{ batch: ProvenWithdrawalJob[]; reassess: () => Promise<boolean> }> {
    const policy = {
      ...this.options.defaultBatchingPolicy,
      ...portalPolicy,
    };

    const allowingSkip = this.options.transactionPolicy.allowSkip;
    const floors = { perOp: policy.minWithdrawalReward, batch: policy.minBatchReward };
    const poolContract = this.options.pool.getContract();
    const account = this.options.senderAddress.toString();

    // Get tx gas from simulating the Pool call; get subsidy from the manager, at the given gas price.
    const quote = async (
      jobs: readonly ProvenWithdrawalJob[],
      gasPriceWei: bigint,
    ): Promise<{ totalGas: bigint; subsidy: bigint }> => {
      if (jobs.length === 0) {
        return { totalGas: 0n, subsidy: 0n };
      }
      // Skip the subsidy-manager query when the policy submits regardless of profit.
      const subsidy = policy.allowUnprofitable
        ? 0n
        : (await subsidyModel.quoteBatch(jobs.map(toRewardContext), { gasPriceWei, allowingSkip })).subsidy;
      const args = [
        context.l1Portal.toString(),
        context.subsidyManager.toString(),
        jobs.map(toWithdrawalRequest),
        floors,
      ] as const;
      // Gas estimation is still needed to honour the batch gas cap.
      const totalGas = allowingSkip
        ? await poolContract.estimateGas.processWithdrawalsAllowingSkip(args, { account })
        : await poolContract.estimateGas.processWithdrawals(args, { account });
      return { totalGas, subsidy };
    };

    const isBatchProfitable = (gas: bigint, reward: bigint, gasPriceWei: bigint): Promise<boolean> =>
      policy.allowUnprofitable
        ? Promise.resolve(true)
        : this.isProfitable({
            token: context.token,
            gas,
            gasPriceWei,
            reward,
            minProfit: policy.minBatchProfit,
            minProfitMarginBps: policy.minBatchProfitMarginBps,
          });

    // The price a batch is quoted, checked, and pinned at: the network estimate raised to the model's
    // reimbursement ceiling when one is known (see computeSafeGasPriceWei).
    const safeGasPrice = async (): Promise<bigint> =>
      computeSafeGasPriceWei({
        networkGasPriceWei: await this.options.priceOracle.getGasCost(1n),
        maxGasPriceWei: await subsidyModel.getMaxGasPriceWei?.(),
      });

    // Prices only feed the profitability check, so skip them when the policy submits regardless of profit.
    const gasPriceAtSelection = policy.allowUnprofitable ? 0n : await safeGasPrice();
    const batch = await selectProfitableBatch(candidates, jobs => quote(jobs, gasPriceAtSelection), {
      tipOf: job => job.message.processorTip,
      maxItemsPerBatch: policy.maxItemsPerBatch,
      maxBatchGas: this.options.transactionPolicy.maxBatchGas,
      isBatchProfitable: (gas, reward) => isBatchProfitable(gas, reward, gasPriceAtSelection),
    });

    // Called before submission to reassess profitability.
    const reassess = async (): Promise<boolean> => {
      if (policy.allowUnprofitable) {
        // Submitting regardless of profit: no re-quote or re-price needed.
        return true;
      }
      // Gas price is the dominant, effectively monotonic driver of a fixed batch's profit — if it has not risen
      // since selection, the batch is at least as profitable as when it cleared, so we skip the re-quote.
      // Quoting at the model's ceiling already covers any network move below it, and a prompt submission within
      // the oracle's TTL reads the same cached gas price, so both short-circuit here.
      const gasPriceNow = await safeGasPrice();
      if (gasPriceNow <= gasPriceAtSelection) {
        return true;
      }
      const { totalGas, subsidy } = await quote(batch, gasPriceNow);
      const reward = batch.reduce((sum, job) => sum + job.message.processorTip, 0n) + subsidy;
      return isBatchProfitable(totalGas, reward, gasPriceNow);
    };

    return { batch, reassess };
  }

  private async isProfitable({
    token,
    gas,
    gasPriceWei,
    reward,
    minProfit,
    minProfitMarginBps,
  }: {
    token: EthAddress;
    gas: bigint;
    /** Same price the batch was quoted and will be pinned at; keeps this check consistent with the quote. */
    gasPriceWei: bigint;
    reward: bigint;
    minProfit: bigint;
    minProfitMarginBps: bigint;
  }): Promise<boolean> {
    const gasCostValue = await this.options.priceOracle.getNativeTokenPrice(gas * gasPriceWei);
    const rewardPrice = await this.options.priceOracle.getTokenPrice(token, reward);
    const profit = rewardPrice - gasCostValue;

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
