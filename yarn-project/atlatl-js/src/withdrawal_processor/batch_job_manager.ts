import { OutboxContract } from '@aztec/ethereum/contracts';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { RunningPromise } from '@aztec/foundation/running-promise';

import { PoolContract } from '@oxide/l1-contracts/pool.js';

import type { Hex } from 'viem';

import { selectBatch, sortByTipDescending } from '../batch_selection.js';
import { type BatchSubmissionOptions, buildBatchSubmission, toWithdrawalRequest } from './batch_publisher.js';
import {
  BatchingPolicy,
  CandidateWithdrawalJob,
  PortalConfig,
  ProvenWithdrawalJob,
  TransactionPolicy,
  omitUndefined,
} from './types.js';
import type { WithdrawalJobStore } from './withdrawal_job_store.js';

export interface BatchJobManagerOptions {
  portals: PortalConfig[];
  store: WithdrawalJobStore;
  outbox: OutboxContract;
  pool: PoolContract;
  /** Signer EOA the batch tx is sent from. */
  senderAddress: EthAddress;
  /** OperationExecutor wrapped submissions run through; the Pool sees it as msg.sender. */
  operationExecutor: EthAddress;
  transactionPolicy: TransactionPolicy;
  defaultBatchingPolicy: BatchingPolicy;
  intervalMs: number;
  deferralBackoffMs: number;
  maxRetries: number;
  publisher: {
    addBatch(batch: CandidateWithdrawalJob[], opts: BatchSubmissionOptions): void;
  };
  onError?: (error: unknown) => void | Promise<void>;
  log?: Logger;
}

/**
 * Screens stored jobs and emits per-Portal batch candidates. Payment is asserted on-chain by the executor's
 * positive-payout check in the default (wrapped) mode — the Pool enforces no reward minimum of its own — so the
 * manager does no pricing: it parks under-tipped jobs, pre-screens the batch, and packs it to the item and
 * tx-gas caps.
 */
export class BatchJobManager {
  private readonly loops: RunningPromise[] = [];
  private readonly log: Logger;

  constructor(private readonly options: BatchJobManagerOptions) {
    this.log = options.log ?? createLogger('atlatl:batch-job-manager');
  }

  start(): Promise<void> {
    if (this.loops.length > 0) {
      throw new Error('BatchJobManager already started');
    }
    const logger = this.options.log ?? createLogger('atlatl:batch-job-manager');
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
      // Only one job needs to be ready (no backoff or its backoff expired) to trigger re-screening. Always
      // evaluate all proven jobs together so a deferred job still joins the next batch.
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
    let allowUnprofitable: boolean;
    let portalFailedJobs: ProvenWithdrawalJob[];
    let underTippedJobs: ProvenWithdrawalJob[];
    try {
      ({ batch, allowUnprofitable, portalFailedJobs, underTippedJobs } = await this.findSubmittableJobs(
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
      // Nothing submittable — every candidate misses a floor or the pre-screen: hold the evaluated set out of
      // re-screening until the next backoff expires.
      await this.deferJobs(candidates.filter(job => !underTippedJobs.includes(job) && !portalFailedJobs.includes(job)));
      return;
    }

    const candidateJobs: CandidateWithdrawalJob[] = batch.map(job => ({ ...job, status: 'candidate' }));
    try {
      // Throw if any jobs are missing, since a submittable batch requires all jobs to be available.
      await this.options.store.updateJobs(candidateJobs, /* throwIfMissing */ true);
      this.options.publisher.addBatch(candidateJobs, { allowUnprofitable });
    } catch (error: any) {
      // A failure here can leave rows 'candidate' and pollPortal waits forever. Roll the batch back to 'proven' so
      // the next poll re-evaluates it; rows that vanished mid-flip are skipped.
      this.log.warn(`Error staging candidate batch, rolling it back to proven: ${error}`);
      await this.options.store.updateJobs(batch, /* throwIfMissing */ false);
    }
  }

  // Stamp a backoff on jobs the manager declined so they are not re-screened until the backoff expires.
  private async deferJobs(jobs: ProvenWithdrawalJob[]): Promise<void> {
    const deferredUntil = Date.now() + this.options.deferralBackoffMs;
    await this.options.store.updateJobs(jobs.map(job => ({ ...job, deferredUntil })));
  }

  private async findSubmittableJobs(
    { context, policy: portalPolicy }: PortalConfig,
    candidates: ProvenWithdrawalJob[],
  ): Promise<{
    batch: ProvenWithdrawalJob[];
    allowUnprofitable: boolean;
    portalFailedJobs: ProvenWithdrawalJob[];
    underTippedJobs: ProvenWithdrawalJob[];
  }> {
    const policy = {
      ...this.options.defaultBatchingPolicy,
      ...omitUndefined(portalPolicy ?? {}),
    };

    const poolContract = this.options.pool.getContract();
    // The wrapped submission reaches the Pool through the executor, so the pre-screen must simulate the Pool
    // call as the account the Pool will actually see as msg.sender.
    const account = policy.allowUnprofitable
      ? this.options.senderAddress.toString()
      : this.options.operationExecutor.toString();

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
      eligibleJobs = screened.filter((_, i) => result[i].success);
      portalFailedJobs = screened.filter((_, i) => !result[i].success);
    }

    if (eligibleJobs.length === 0) {
      return {
        batch: [],
        allowUnprofitable: policy.allowUnprofitable,
        portalFailedJobs,
        underTippedJobs,
      };
    }

    // Quote gas on the exact transaction the publisher will broadcast (wrapped through the executor in the
    // default mode), so the tx gas cap bounds the real submission.
    const quote = async (jobs: readonly ProvenWithdrawalJob[]): Promise<{ totalGas: bigint }> => {
      if (jobs.length === 0) {
        return { totalGas: 0n };
      }
      const request = buildBatchSubmission({
        pool: this.options.pool.address,
        operationExecutor: this.options.operationExecutor,
        payoutToken: context.token,
        args: [context.l1Portal.toString(), context.subsidyManager.toString(), jobs.map(toWithdrawalRequest)],
        allowUnprofitable: policy.allowUnprofitable,
      });
      const totalGas = await this.options.pool.client.estimateGas({
        account: this.options.senderAddress.toString() as Hex,
        to: request.to,
        data: request.data,
      });
      return { totalGas };
    };

    const { batch } = await selectBatch(eligibleJobs, quote, {
      tipOf: job => job.message.processorTip,
      maxItemsPerBatch: policy.maxItemsPerBatch,
      maxBatchGas: this.options.transactionPolicy.maxBatchGas,
    });

    return {
      batch,
      allowUnprofitable: policy.allowUnprofitable,
      portalFailedJobs,
      underTippedJobs,
    };
  }
}
