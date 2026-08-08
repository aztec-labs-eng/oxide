import { OutboxContract } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { PoolContract, RewardContext } from '@oxide/l1-contracts/pool.js';

import { selectProfitableBatch, sortByTipDescending } from '../batch_selection.js';
import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
import { computeSafeGasPriceWei } from '../subsidy_model.js';
import { toWithdrawalRequest } from './batch_publisher.js';
import { EXECUTOR_MAX_OVERHEAD_GAS } from './config.js';
import {
  BatchingPolicy,
  CandidateWithdrawalJob,
  PortalConfig,
  ProvenWithdrawalJob,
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
  priceOracle: ChainlinkPriceOracle;
  /** The L1 gas price selection prices batches at. */
  getGasPriceWei: () => Promise<bigint>;
  transactionPolicy: TransactionPolicy;
  defaultBatchingPolicy: BatchingPolicy;
  /** Batch withdrawals even when the reward does not cover gas; skips all pricing and profit checks. */
  allowUnprofitable: boolean;
  intervalMs: number;
  deferralBackoffMs: number;
  maxRetries: number;
  publisher: { addBatch(batch: CandidateWithdrawalJob[]): void };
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
    let portalFailedJobs: ProvenWithdrawalJob[];
    let underTippedJobs: ProvenWithdrawalJob[];
    try {
      ({ batch, portalFailedJobs, underTippedJobs } = await this.findProfitableJobs(portal, candidates));
    } catch (error) {
      // Selection is deterministic over the candidate set, so a persistent failure (e.g. an op that makes gas
      // estimation revert) would re-select and re-fail the same set every poll. Back the set off so the poller is
      // not hot-looping on it.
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
      // Nothing submittable — the set is unprofitable: hold it out of re-pricing until quotes could have moved.
      await this.deferJobs(candidates.filter(job => !underTippedJobs.includes(job) && !portalFailedJobs.includes(job)));
      return;
    }

    const candidateJobs: CandidateWithdrawalJob[] = batch.map(job => ({ ...job, status: 'candidate' }));
    try {
      // Throw if any jobs are missing, since a profitable batch requires all jobs to be available.
      await this.options.store.updateJobs(candidateJobs, /* throwIfMissing */ true);
      this.options.publisher.addBatch(candidateJobs);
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
    portalFailedJobs: ProvenWithdrawalJob[];
    underTippedJobs: ProvenWithdrawalJob[];
  }> {
    const policy = {
      ...this.options.defaultBatchingPolicy,
      ...omitUndefined(portalPolicy ?? {}),
    };
    const { allowUnprofitable } = this.options;

    const poolContract = this.options.pool.getContract();
    const account = this.options.senderAddress.toString();

    const underTippedJobs = candidates.filter(job => job.message.processorTip < policy.minWithdrawalTip);
    let eligibleJobs = candidates.filter(job => job.message.processorTip >= policy.minWithdrawalTip);
    let portalFailedJobs: ProvenWithdrawalJob[] = [];

    if (eligibleJobs.length > 0) {
      // Simulate to find the jobs whose Portal call the Pool would skip, and exclude them from the eligible jobs.
      // The bare Pool call is enough here — the per-op ProcessResult[] is what this needs, and Pool behavior is
      // sender-independent, so wrapping in the executor would only obscure the result.
      const screened = sortByTipDescending(eligibleJobs, job => job.message.processorTip).slice(
        0,
        policy.maxItemsPerBatch ?? eligibleJobs.length,
      );
      const { result } = await poolContract.simulate.processWithdrawals(
        [context.l1Portal.toString(), context.subsidyManager.toString(), screened.map(toWithdrawalRequest)],
        { account },
      );
      eligibleJobs = screened.filter((_, i) => result[i].success);
      portalFailedJobs = screened.filter((_, i) => !result[i].success);
    }

    if (eligibleJobs.length === 0) {
      return { batch: [], portalFailedJobs, underTippedJobs };
    }

    // Get tx gas from simulating the Pool call; get subsidy from the manager, at the given gas price.
    const quote = async (
      jobs: readonly ProvenWithdrawalJob[],
      gasPriceWei: bigint,
    ): Promise<{ totalGas: bigint; subsidy: bigint }> => {
      if (jobs.length === 0) {
        return { totalGas: 0n, subsidy: 0n };
      }
      // Skip the subsidy-manager query when the relayer submits regardless of profit.
      const subsidy = allowUnprofitable
        ? 0n
        : (await subsidyModel.quoteBatch(jobs.map(toRewardContext), { gasPriceWei })).subsidy;
      const args = [
        context.l1Portal.toString(),
        context.subsidyManager.toString(),
        jobs.map(toWithdrawalRequest),
      ] as const;
      // Gas estimation is still needed to honour the batch gas cap. The estimate is of the bare Pool call, but the
      // publisher submits through the OperationExecutor — add its overhead so the profit check and the gas cap
      // price the tx that is actually sent.
      const totalGas =
        (await poolContract.estimateGas.processWithdrawals(args, { account })) + EXECUTOR_MAX_OVERHEAD_GAS;
      return { totalGas, subsidy };
    };

    const isBatchProfitable = (gas: bigint, reward: bigint, gasPriceWei: bigint): Promise<boolean> =>
      allowUnprofitable
        ? Promise.resolve(true)
        : this.isProfitable({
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
        networkGasPriceWei: await this.options.getGasPriceWei(),
        maxGasPriceWei: await subsidyModel.getMaxGasPriceWei?.(),
      });

    // Prices only feed the profitability check, so skip them when the relayer submits regardless of profit.
    const gasPriceAtSelection = allowUnprofitable ? 0n : await safeGasPrice();
    const { batch } = await selectProfitableBatch(eligibleJobs, jobs => quote(jobs, gasPriceAtSelection), {
      tipOf: job => job.message.processorTip,
      maxItemsPerBatch: policy.maxItemsPerBatch,
      maxBatchGas: this.options.transactionPolicy.maxBatchGas,
      isBatchProfitable: (gas, reward) => isBatchProfitable(gas, reward, gasPriceAtSelection),
    });

    return { batch, portalFailedJobs, underTippedJobs };
  }

  private async isProfitable({
    gas,
    gasPriceWei,
    reward,
    minProfit,
    minProfitMarginBps,
  }: {
    gas: bigint;
    /** Same price the batch was quoted and will be pinned at; keeps this check consistent with the quote. */
    gasPriceWei: bigint;
    reward: bigint;
    minProfit: bigint;
    minProfitMarginBps: bigint;
  }): Promise<boolean> {
    // The reward is in the 18-decimal USD-pegged Portal underlying, so it is already on the oracle's quote scale.
    const gasCostValue = await this.options.priceOracle.ethToUSD(gas * gasPriceWei);
    const profit = reward - gasCostValue;

    if (profit < minProfit) {
      return false;
    }

    return profit * 10_000n >= reward * minProfitMarginBps;
  }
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
