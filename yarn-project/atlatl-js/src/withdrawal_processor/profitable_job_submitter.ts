import { OutboxContract } from '@aztec/ethereum/contracts';
import type { ViemClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { PlainWithdrawalExecutorAbi } from '@oxide/l1-contracts';

import { getContract, maxUint256 } from 'viem';

import { MAX_ITEMS_PER_BATCH, sortByTipDescending } from '../batch_selection.js';
import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
import { CandidateWithdrawalJob, PortalConfig, ProvenWithdrawalJob, WithdrawalPolicy, omitUndefined } from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';
import { toWithdrawalRequest } from './withdrawal_publisher.js';

export interface ProfitableJobSubmitterOptions {
  portals: PortalConfig[];
  store: WithdrawalJobStore;
  outbox: OutboxContract;
  plainWithdrawalExecutor: EthAddress;
  client: ViemClient;
  senderAddress: EthAddress;
  priceOracle: ChainlinkPriceOracle;
  /**
   * The per-gas price a job is judged at. Must be the max fee the tx carries, which is what `WithdrawalPublisher`
   * denominates its payout floor in; anything lower selects jobs the publisher then always rejects.
   */
  getEffectiveGasPriceWei: () => Promise<bigint>;
  defaultWithdrawalPolicy: WithdrawalPolicy;
  allowUnprofitable: boolean;
  intervalMs: number;
  /** How long a Portal whose proven set did not change is left alone after an evaluation declined to submit it. */
  deferralBackoffMs: number;
  maxRetries: number;
  publisher: { addJob(job: CandidateWithdrawalJob): void };
  onError?: (error: unknown) => void | Promise<void>;
  log?: Logger;
}

/** Evaluates stored jobs and emits profitable per-Portal job candidates, one tx per job. */
export class ProfitableJobSubmitter {
  private readonly loops: RunningPromise[] = [];
  /** Per Portal: the proven set the last evaluation ran on, and when an unchanged set may be evaluated again. */
  private readonly lastEvaluation = new Map<string, { provenSet: string; until: number }>();
  private readonly log: Logger;

  constructor(private readonly options: ProfitableJobSubmitterOptions) {
    this.log = options.log ?? createLogger('atlatl:withdrawal-job-submitter');
  }

  start(): Promise<void> {
    if (this.loops.length > 0) {
      throw new Error('ProfitableJobSubmitter already started');
    }
    const logger = this.options.log ?? createLogger('atlatl:withdrawal-job-submitter');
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
      // A candidate is a job already handed to the publisher; wait for it to settle before selecting more.
      if (jobs.some(job => job.status === 'candidate')) {
        return;
      }
      const proven = jobs.filter((job): job is ProvenWithdrawalJob => job.status === 'proven');
      if (proven.length === 0) {
        return;
      }
      // Selection is deterministic over the whole proven set, so re-running it on an unchanged set gives the same
      // answer until a quote moves. Wait out the backoff in that case. Any change to the set - a new job, a
      // published one deleted, one pulled out to retry - is new input, so evaluate at once.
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
    const { profitable, portalFailedJobs, underTippedJobs } = await this.findProfitableJobs(portal, candidates);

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
    if (profitable.length === 0) {
      return;
    }

    const candidateJobs: CandidateWithdrawalJob[] = profitable.map(job => ({ ...job, status: 'candidate' }));
    try {
      // Throw if any jobs are missing, since every staged candidate must be handed to the publisher.
      await this.options.store.updateJobs(candidateJobs, /* throwIfMissing */ true);
      for (const job of candidateJobs) {
        this.options.publisher.addJob(job);
      }
    } catch (error: any) {
      // A failure here can leave rows 'candidate' and pollPortal waits forever. Roll the jobs back to 'proven' so
      // the next poll re-evaluates them; rows that vanished mid-flip are skipped.
      this.log.warn(`Error staging candidate jobs, rolling them back to proven: ${error}`);
      await this.options.store.updateJobs(profitable, /* throwIfMissing */ false);
    }
  }

  private async findProfitableJobs(
    { context, policy: portalPolicy }: PortalConfig,
    candidates: ProvenWithdrawalJob[],
  ): Promise<{
    profitable: ProvenWithdrawalJob[];
    portalFailedJobs: ProvenWithdrawalJob[];
    underTippedJobs: ProvenWithdrawalJob[];
  }> {
    const policy = {
      ...this.options.defaultWithdrawalPolicy,
      ...omitUndefined(portalPolicy ?? {}),
    };
    const { allowUnprofitable } = this.options;

    const executor = getContract({
      address: this.options.plainWithdrawalExecutor.toString(),
      abi: PlainWithdrawalExecutorAbi,
      client: this.options.client,
    });
    const account = this.options.senderAddress.toString();

    const underTippedJobs = candidates.filter(job => job.message.processorTip < policy.minWithdrawalTip);
    const eligibleJobs = candidates.filter(job => job.message.processorTip >= policy.minWithdrawalTip);
    const screened = sortByTipDescending(eligibleJobs, job => job.message.processorTip).slice(0, MAX_ITEMS_PER_BATCH);

    // Needed even under allowUnprofitable: the gas estimate is only correct at the price the job will pay.
    const gasPriceWei = await this.options.getEffectiveGasPriceWei();

    const profitable: ProvenWithdrawalJob[] = [];
    const portalFailedJobs: ProvenWithdrawalJob[] = [];
    for (const job of screened) {
      const args = [
        context.l1Portal.toString(),
        toWithdrawalRequest(job),
        context.subsidyManager.toString(),
        0n,
      ] as const;
      // Simulate first so a job whose Portal call reverts goes to the retry pool. A failure past this point (e.g.
      // a transient RPC error on the gas estimate) fails the whole evaluation instead of burning the job's budget.
      let reward: bigint;
      try {
        const { result } = await executor.simulate.execute(args, {
          account,
          gasPrice: gasPriceWei,
          stateOverride: [{ address: account, balance: maxUint256 }],
        });
        reward = result;
      } catch {
        portalFailedJobs.push(job);
        continue;
      }

      // The balance override keeps the priced call from being capped by the sender.
      const totalGas = await executor.estimateGas.execute(args, {
        account,
        gasPrice: gasPriceWei,
        stateOverride: [{ address: account, balance: maxUint256 }],
      });

      if (allowUnprofitable) {
        profitable.push(job);
        continue;
      }

      const profit = reward - (await this.options.priceOracle.weiToUSD(totalGas * gasPriceWei));
      if (profit >= policy.minWithdrawalProfit && profit * 10_000n >= reward * policy.minWithdrawalProfitMarginBps) {
        profitable.push(job);
      }
    }

    return { profitable, portalFailedJobs, underTippedJobs };
  }
}

/** Identity of a proven set, so an evaluation can tell whether its input changed. Order-independent. */
function provenSetKey(jobs: ProvenWithdrawalJob[]): string {
  return jobs
    .map(job => job.id)
    .sort()
    .join(',');
}
