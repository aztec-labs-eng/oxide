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
  RewardFloors,
  TransactionPolicy,
  omitUndefined,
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
  deferralBackoffMs: number;
  publisher: { addBatch(batch: CandidateWithdrawalJob[], floors: RewardFloors): void };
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
      // A candidate is a batch already handed to the publisher; wait for it to settle before selecting another.
      if (jobs.some(job => job.status === 'candidate')) {
        return;
      }
      const proven = jobs.filter((job): job is ProvenWithdrawalJob => job.status === 'proven');
      // Only one job needs to be ready (no backoff or its backoff expired) to trigger re-pricing. Always evaluate all
      // proven jobs together, even if some are currently deferred — sometimes a batch is only profitable if combined,
      // while the jobs alone would not meet the profit threshold. Splitting them up by backoff timing could stop
      // profitable batches from ever forming.
      const now = Date.now();
      const ready = proven.some(job => job.deferredUntil === undefined || job.deferredUntil <= now);
      if (ready) {
        await this.evaluatePortal(portal, proven);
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

    const { batch, floors } = await this.findProfitableJobs(portal, candidates);
    if (batch.length === 0) {
      // An empty batch means even the highest-tip candidate misses the floor, so the whole set is unprofitable: hold
      // the evaluated jobs out of re-pricing until quotes could have moved. A non-empty batch's unselected remainder
      // is left alone (it may just not have fit).
      await this.deferJobs(candidates);
      return;
    }

    const candidateJobs: CandidateWithdrawalJob[] = batch.map(job => ({ ...job, status: 'candidate' }));
    try {
      // Throw if any jobs are missing, since a profitable batch requires all jobs to be available.
      await this.options.store.updateJobs(candidateJobs, /* throwIfMissing */ true);
      this.options.publisher.addBatch(candidateJobs, floors);
    } catch (error: any) {
      this.log.debug(`Error updating candidate jobs: ${error}`);
    }
  }

  // Stamp a backoff on jobs the profit manager declined so they are not re-priced until quotes could have changed.
  private async deferJobs(jobs: ProvenWithdrawalJob[]): Promise<void> {
    const deferredUntil = Date.now() + this.options.deferralBackoffMs;
    await this.options.store.updateJobs(jobs.map(job => ({ ...job, deferredUntil })));
  }

  private async findProfitableJobs(
    { context, subsidyModel, policy: portalPolicy }: PortalConfig,
    candidates: ProvenWithdrawalJob[],
  ): Promise<{ batch: ProvenWithdrawalJob[]; floors: RewardFloors }> {
    const policy = {
      ...this.options.defaultBatchingPolicy,
      ...omitUndefined(portalPolicy ?? {}),
    };

    const allowingSkip = this.options.transactionPolicy.allowSkip;
    const configuredFloors = { perOp: policy.minWithdrawalReward, batch: policy.minBatchReward };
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
        configuredFloors,
      ] as const;
      // Gas estimation is still needed to honour the batch gas cap.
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

    // Prices only feed the profitability check, so skip them when the policy submits regardless of profit.
    const gasPriceAtSelection = policy.allowUnprofitable ? 0n : await this.options.priceOracle.getGasCost(1n);
    const { batch, quote: selectedQuote } = await selectProfitableBatch(
      candidates,
      jobs => quote(jobs, gasPriceAtSelection),
      {
        tipOf: job => job.message.processorTip,
        maxItemsPerBatch: policy.maxItemsPerBatch,
        maxBatchGas: this.options.transactionPolicy.maxBatchGas,
        isBatchProfitable,
      },
    );

    // A non-empty batch already cleared the profit policy during selection, so derive the floors from that same
    // quote. `allowUnprofitable` submits regardless of profit, so it pins only the operator's configured floors.
    if (policy.allowUnprofitable || batch.length === 0) {
      return { batch, floors: configuredFloors };
    }
    const batchFloor = await this.computeBatchFloor(context.token, selectedQuote.totalGas, policy);
    // Round-up in the quote->token conversion can push the computed floor just above the reward that cleared
    // selection; cap it at that reward so the pinned floor never rejects the very state it was derived from.
    const selectionReward = batch.reduce((sum, job) => sum + job.message.processorTip, 0n) + selectedQuote.subsidy;
    return {
      batch,
      floors: { perOp: configuredFloors.perOp, batch: max(configuredFloors.batch, min(batchFloor, selectionReward)) },
    };
  }

  // Minimum batch reward, in portal-token units, that still clears the operator's profit policy at `gas`. Pinned as
  // the Pool's batch reward floor, it makes a batch whose reward no longer clears the profit policy revert — free
  // under a private mempool, and never a silent loss on the public one.
  private async computeBatchFloor(
    token: EthAddress,
    gas: bigint,
    policy: Pick<BatchingPolicy, 'minBatchProfit' | 'minBatchProfitMarginBps'>,
  ): Promise<bigint> {
    const oracle = this.options.priceOracle;

    // Flat constraint: the reward must cover gas plus the minimum absolute profit.
    const gasValue = await oracle.getNativeTokenPrice(await oracle.getGasCost(gas));
    const fromProfit = gasValue + policy.minBatchProfit;

    // The margin rule requires profit to be at least `margin` bps of the reward:
    // `profit / reward >= margin`, which gives `reward >= gasValue * 10000 / (10000 - margin)`.
    const margin = policy.minBatchProfitMarginBps;
    const fromMargin = margin > 0n && margin < 10_000n ? ceilDiv(gasValue * 10_000n, 10_000n - margin) : 0n;

    // The binding floor is whichever constraint demands the larger reward.
    const floorValue = max(fromProfit, fromMargin);

    // Convert quote currency -> token: go via native and round up to keep the floor conservative (never below the
    // true break-even).
    const unitNative = await oracle.getNativeTokenPrice(1n);
    const floorNative = unitNative === 0n ? 0n : ceilDiv(floorValue, unitNative);
    return oracle.getTokenAmountForNative(token, floorNative, /* roundUp */ true);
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

function max(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

function min(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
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
