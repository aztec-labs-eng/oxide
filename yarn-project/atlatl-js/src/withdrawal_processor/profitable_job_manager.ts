import { OutboxContract } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { PoolContract, RewardContext } from '@oxide/l1-contracts/pool.js';

import { selectProfitableBatch, sortByTipDescending } from '../batch_selection.js';
import { computeSafeGasPriceWei } from '../subsidy_model.js';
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
  maxRetries: number;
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

    let batch: ProvenWithdrawalJob[];
    let floors: RewardFloors;
    let underRewardedJobs: ProvenWithdrawalJob[];
    let portalFailedJobs: ProvenWithdrawalJob[];
    let underTippedJobs: ProvenWithdrawalJob[];
    try {
      ({ batch, floors, underRewardedJobs, portalFailedJobs, underTippedJobs } = await this.findProfitableJobs(
        portal,
        candidates,
      ));
    } catch (error) {
      // Selection is deterministic over the candidate set, so a persistent failure (e.g. an op that makes the strict
      // Pool call revert during gas estimation) would re-select and re-fail the same set every poll. Back the set off
      // so the poller is not hot-looping on it.
      await this.deferJobs(candidates);
      // Rethrow for onError visibility
      throw error;
    }

    if (underTippedJobs.length > 0) {
      this.log.warn(
        `Parking ${underTippedJobs.length} withdrawal(s) tipping below the configured minimum; re-screened on restart: ` +
          underTippedJobs.map(job => `${job.id} (tip ${job.message.processorTip})`).join(', '),
      );
      await this.options.store.updateJobs(underTippedJobs.map(job => ({ ...job, status: 'unqualified' as const })));
    }

    if (portalFailedJobs.length > 0) {
      this.log.warn(
        `Retrying ${portalFailedJobs.length} withdrawal(s) whose Portal call reverts in the pre-screen: ` +
          portalFailedJobs.map(job => `${job.id} (tip ${job.message.processorTip})`).join(', '),
      );
      await this.options.store.updateJobs(
        portalFailedJobs.map(job => {
          const retries = job.retries + 1;
          return retries > this.options.maxRetries
            ? {
                ...job,
                status: 'failed' as const,
                failureReason: `Portal call reverting in pre-screen after ${job.retries} retries`,
              }
            : { ...job, status: 'retrying' as const, retries };
        }),
      );
    }

    if (batch.length === 0) {
      // Nothing submittable — every candidate misses a floor or the set is unprofitable: hold the evaluated set
      // out of re-pricing until quotes could have moved.
      await this.deferJobs(candidates.filter(job => !underTippedJobs.includes(job) && !portalFailedJobs.includes(job)));
      return;
    }

    if (underRewardedJobs.length > 0) {
      this.log.warn(
        `Deferring ${underRewardedJobs.length} withdrawal(s) whose reward (tip + subsidy) misses the per-op floor: ` +
          underRewardedJobs.map(job => `${job.id} (tip ${job.message.processorTip})`).join(', '),
      );
      await this.deferJobs(underRewardedJobs);
    }

    const candidateJobs: CandidateWithdrawalJob[] = batch.map(job => ({ ...job, status: 'candidate' }));
    try {
      // Throw if any jobs are missing, since a profitable batch requires all jobs to be available.
      await this.options.store.updateJobs(candidateJobs, /* throwIfMissing */ true);
      this.options.publisher.addBatch(candidateJobs, floors);
    } catch (error: any) {
      // A failure here can leave rows 'candidate' and pollPortal waits forever. Roll the batch back to 'proven' so
      // the next poll re-evaluates it; rows that vanished mid-flip are skipped.
      this.log.warn(`Error staging candidate batch, rolling it back to proven: ${error}`);
      await this.options.store.updateJobs(batch, /* throwIfMissing */ false);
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
  ): Promise<{
    batch: ProvenWithdrawalJob[];
    floors: RewardFloors;
    underRewardedJobs: ProvenWithdrawalJob[];
    portalFailedJobs: ProvenWithdrawalJob[];
    underTippedJobs: ProvenWithdrawalJob[];
  }> {
    const policy = {
      ...this.options.defaultBatchingPolicy,
      ...omitUndefined(portalPolicy ?? {}),
    };

    const allowingSkip = this.options.transactionPolicy.allowSkip;
    const configuredFloors = { perOp: policy.minWithdrawalReward, batch: policy.minBatchReward };
    const poolContract = this.options.pool.getContract();
    const account = this.options.senderAddress.toString();

    const underTippedJobs = candidates.filter(job => job.message.processorTip < policy.minWithdrawalTip);
    let eligibleJobs = candidates.filter(job => job.message.processorTip >= policy.minWithdrawalTip);
    let underRewardedJobs: ProvenWithdrawalJob[] = [];
    let portalFailedJobs: ProvenWithdrawalJob[] = [];

    if (eligibleJobs.length > 0) {
      // Simulate the allow-skip call to find the jobs the Pool would skip, and exclude them from the eligible jobs.
      const screened = sortByTipDescending(eligibleJobs, job => job.message.processorTip).slice(
        0,
        policy.maxItemsPerBatch ?? eligibleJobs.length,
      );
      const { result } = await poolContract.simulate.processWithdrawalsAllowingSkip(
        [
          context.l1Portal.toString(),
          context.subsidyManager.toString(),
          screened.map(toWithdrawalRequest),
          { perOp: configuredFloors.perOp, batch: 0n },
        ],
        { account },
      );
      eligibleJobs = screened.filter((_, i) => result[i].success);
      // A skipped entry failed the per-op reward floor or the Portal call itself. We can't always tell apart the two,
      // but a skipped entry with tip >= perOp provably passed the floor and its Portal call must have reverted.
      // The converse is not provable. It's deferred forever instead of burning retries. Harmless today (the only
      // WithdrawalSubsidyManager pays zero per-op subsidy, so a sane relayer should always set configuredFloors.perOp
      // to zero).
      // TODO: if a subsidy manager that pays per-op subsidy is deployed, disambiguate by re-simulating just the
      // skipped sub-perOp entries with `perOp: 0` — anything still skipped is then provably a Portal failure.
      const skipped = screened.filter((_, i) => !result[i].success);
      portalFailedJobs = skipped.filter(job => job.message.processorTip >= configuredFloors.perOp);
      underRewardedJobs = skipped.filter(job => job.message.processorTip < configuredFloors.perOp);
    }

    if (eligibleJobs.length === 0) {
      return { batch: [], floors: configuredFloors, underRewardedJobs, portalFailedJobs, underTippedJobs };
    }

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
    const { batch, quote: selectedQuote } = await selectProfitableBatch(
      eligibleJobs,
      jobs => quote(jobs, gasPriceAtSelection),
      {
        tipOf: job => job.message.processorTip,
        maxItemsPerBatch: policy.maxItemsPerBatch,
        maxBatchGas: this.options.transactionPolicy.maxBatchGas,
        isBatchProfitable: (gas, reward) => isBatchProfitable(gas, reward, gasPriceAtSelection),
      },
    );

    // A non-empty batch already cleared the profit policy during selection, so derive the floors from that same
    // quote. `allowUnprofitable` submits regardless of profit, so it pins only the operator's configured floors.
    if (policy.allowUnprofitable || batch.length === 0) {
      return { batch, floors: configuredFloors, underRewardedJobs, portalFailedJobs, underTippedJobs };
    }
    const batchFloor = await this.computeBatchFloor(context.token, selectedQuote.totalGas, gasPriceAtSelection, policy);
    // Round-up in the quote->token conversion can push the computed floor just above the reward that cleared
    // selection; cap it at that reward so the pinned floor never rejects the very state it was derived from.
    const selectionReward = batch.reduce((sum, job) => sum + job.message.processorTip, 0n) + selectedQuote.subsidy;
    return {
      batch,
      floors: { perOp: configuredFloors.perOp, batch: max(configuredFloors.batch, min(batchFloor, selectionReward)) },
      underRewardedJobs,
      portalFailedJobs,
      underTippedJobs,
    };
  }

  // Minimum batch reward, in portal-token units, that still clears the operator's profit policy at `gas`. Pinned as
  // the Pool's batch reward floor, it makes a batch whose reward no longer clears the profit policy revert — free
  // under a private mempool, and never a silent loss on the public one.
  private async computeBatchFloor(
    token: EthAddress,
    gas: bigint,
    gasPriceWei: bigint,
    policy: Pick<BatchingPolicy, 'minBatchProfit' | 'minBatchProfitMarginBps'>,
  ): Promise<bigint> {
    const oracle = this.options.priceOracle;

    // Value gas at the same price the batch was quoted and will be broadcast at (the model's reimbursement ceiling
    // when one is known), so the pinned floor stays sound even when the send raises the gas price to that ceiling.
    const gasValue = await oracle.getNativeTokenPrice(gas * gasPriceWei);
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
    messageLeafIndex: job.message.membershipWitness.leafIndex,
    pathLength: BigInt(job.message.membershipWitness.siblingPath.pathSize),
    tip: job.message.processorTip,
    policyData: job.message.policyData,
  };
}
