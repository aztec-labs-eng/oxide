import { OutboxContract } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { PoolContract } from '@oxide/l1-contracts/pool.js';

import { maxUint256 } from 'viem';

import { selectProfitableBatch, sortByTipDescending } from '../batch_selection.js';
import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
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
  /**
   * The per-gas price the batch is judged at. Must be the max fee the tx carries, which is what `BatchPublisher`
   * denominates its payout floor in; anything lower selects batches the publisher then always rejects.
   */
  getEffectiveGasPriceWei: () => Promise<bigint>;
  transactionPolicy: TransactionPolicy;
  defaultBatchingPolicy: BatchingPolicy;
  allowUnprofitable: boolean;
  intervalMs: number;
  /** How long a Portal whose proven set did not change is left alone after an evaluation declined to submit it. */
  deferralBackoffMs: number;
  maxRetries: number;
  publisher: { addBatch(batch: CandidateWithdrawalJob[]): void };
  onError?: (error: unknown) => void | Promise<void>;
  log?: Logger;
}

/** Evaluates stored jobs and emits profitable per-Portal batch candidates. */
export class ProfitableJobManager {
  private readonly loops: RunningPromise[] = [];
  /** Per Portal: the proven set the last evaluation ran on, and when an unchanged set may be evaluated again. */
  private readonly lastEvaluation = new Map<string, { provenSet: string; until: number }>();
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
      if (proven.length === 0) {
        return;
      }
      // Selection is deterministic over the whole proven set and trims from the lowest tip down, so re-running it on
      // an unchanged set gives the same answer until a quote moves. Wait out the backoff in that case. Any change to
      // the set - a new job, a published one deleted, one pulled out to retry - is new input, so evaluate at once.
      const provenSet = provenSetKey(proven);
      const last = this.lastEvaluation.get(portal.context.l1Portal.toString());
      if (last && last.provenSet === provenSet && Date.now() < last.until) {
        return;
      }
      this.lastEvaluation.set(portal.context.l1Portal.toString(), {
        provenSet,
        until: Date.now() + this.options.deferralBackoffMs,
      });
      await this.evaluatePortal(portal, proven);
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

    // A persistent failure here (e.g. an op that makes gas estimation revert) leaves the set unchanged, so
    // pollPortal's backoff is what stops it from re-failing every poll. The throw reaches onError.
    const { batch, portalFailedJobs, underTippedJobs } = await this.findProfitableJobs(portal, candidates);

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

    // Nothing submittable: the set is unprofitable, and pollPortal's backoff holds it out of re-pricing.
    if (batch.length === 0) {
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

  private async findProfitableJobs(
    { context, policy: portalPolicy }: PortalConfig,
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
      const screened = sortByTipDescending(eligibleJobs, job => job.message.processorTip).slice(
        0,
        policy.maxItemsPerBatch ?? eligibleJobs.length,
      );
      const { result } = await poolContract.simulate.processWithdrawals(
        [context.l1Portal.toString(), context.subsidyManager.toString(), screened.map(toWithdrawalRequest)],
        { account },
      );
      const [results] = result;
      eligibleJobs = screened.filter((_, i) => results[i].success);
      portalFailedJobs = screened.filter((_, i) => !results[i].success);
    }

    if (eligibleJobs.length === 0) {
      return { batch: [], portalFailedJobs, underTippedJobs };
    }

    const quote = async (
      jobs: readonly ProvenWithdrawalJob[],
      effectiveGasPriceWei: bigint,
    ): Promise<{ totalGas: bigint; subsidy: bigint }> => {
      if (jobs.length === 0) {
        return { totalGas: 0n, subsidy: 0n };
      }
      const args = [
        context.l1Portal.toString(),
        context.subsidyManager.toString(),
        jobs.map(toWithdrawalRequest),
      ] as const;
      // Priced, so the estimate covers the subsidy-release branch; at a zero gas price the subsidy quotes to 0 and
      // that branch is never taken. The balance override keeps the priced call from being capped by the sender.
      const totalGas =
        (await poolContract.estimateGas.processWithdrawals(args, {
          account,
          gasPrice: effectiveGasPriceWei,
          stateOverride: [{ address: account, balance: maxUint256 }],
        })) + EXECUTOR_MAX_OVERHEAD_GAS;
      // Skip the simulation when the relayer submits regardless of profit.
      if (allowUnprofitable) {
        return { totalGas, subsidy: 0n };
      }
      const { result } = await poolContract.simulate.processWithdrawals(args, {
        account,
        gasPrice: effectiveGasPriceWei,
        stateOverride: [{ address: account, balance: maxUint256 }],
      });
      return { totalGas, subsidy: result[1] };
    };

    const isBatchProfitable = (gas: bigint, reward: bigint, effectiveGasPriceWei: bigint): Promise<boolean> =>
      allowUnprofitable
        ? Promise.resolve(true)
        : this.isProfitable({
            gas,
            effectiveGasPriceWei,
            reward,
            minProfit: policy.minBatchProfit,
            minProfitMarginBps: policy.minBatchProfitMarginBps,
          });

    // Needed even under allowUnprofitable: the gas estimate is only correct at the price the batch will pay.
    const gasPriceAtSelection = await this.options.getEffectiveGasPriceWei();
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
    effectiveGasPriceWei,
    reward,
    minProfit,
    minProfitMarginBps,
  }: {
    gas: bigint;
    /** Same price the batch was quoted at; keeps this check consistent with the quote. */
    effectiveGasPriceWei: bigint;
    reward: bigint;
    minProfit: bigint;
    minProfitMarginBps: bigint;
  }): Promise<boolean> {
    // The reward is in the 18-decimal USD-pegged Portal underlying, so it is already on the oracle's quote scale.
    const gasCostValue = await this.options.priceOracle.weiToUSD(gas * effectiveGasPriceWei);
    const profit = reward - gasCostValue;

    if (profit < minProfit) {
      return false;
    }

    return profit * 10_000n >= reward * minProfitMarginBps;
  }
}

/** Identity of a proven set, so an evaluation can tell whether its input changed. Order-independent. */
function provenSetKey(jobs: ProvenWithdrawalJob[]): string {
  return jobs
    .map(job => job.id)
    .sort()
    .join(',');
}
