import { BlockNumber } from '@aztec/foundation/branded-types';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';
import { RunningPromise } from '@aztec/foundation/running-promise';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import { AztecNode } from '@aztec/stdlib/interfaces/client';
import {
  L2ToL1MembershipWitness,
  computeL2ToL1MembershipWitness,
  getL2ToL1MessageLeafId,
} from '@aztec/stdlib/messaging';

import {
  Binding,
  BuildProcessDataResult,
  ObservedTx,
  PortalAdaptor,
  PortalConfig,
  WithdrawalJob,
  portalId,
} from './types.js';
import { NewWithdrawalJob, WithdrawalJobStore } from './withdrawal_job_store.js';

export interface PortalJobBuilderOptions {
  binding: Binding;
  node: AztecNode;
  portals: PortalConfig[];
  store: WithdrawalJobStore;
  retryIntervalMs: number;
  maxRetries: number;
  onError?: (error: unknown) => void | Promise<void>;
  log?: Logger;
}

/** Discovers Portal-specific withdrawal messages and builds withdrawal jobs. */
export class PortalJobBuilder {
  private readonly adaptors = new Map<string, PortalAdaptor>();
  private readonly log: Logger;
  private stopped = false;
  private readonly queue = new SerialQueue();
  private provenInFlight?: Promise<void>;
  private retryLoop?: RunningPromise;

  constructor(private readonly options: PortalJobBuilderOptions) {
    for (const { context, adaptor } of options.portals) {
      this.adaptors.set(portalId(context.l1Portal), adaptor);
    }

    this.log = options.log ?? createLogger('atlatl:portal-job-builder');
  }

  start(): void {
    if (this.retryLoop) {
      return;
    }
    this.retryLoop = new RunningPromise(() => this.processDiscovered(), this.log, this.options.retryIntervalMs);
    this.queue.start();
    this.retryLoop.start();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.retryLoop?.stop();
    this.retryLoop = undefined;
    await this.queue.cancel();
  }

  async discoverJobs(blockNumber: BlockNumber, txs: ObservedTx[]): Promise<void> {
    if (this.stopped) {
      return;
    }
    await this.queue.put(() => this.runDiscoverJobs(blockNumber, txs));
  }

  private async runDiscoverJobs(blockNumber: BlockNumber, txs: ObservedTx[]): Promise<void> {
    const existingJobs = await this.options.store.getJobs({ fromBlock: blockNumber, toBlock: blockNumber });
    if (existingJobs.length > 0) {
      this.log.debug(`Jobs already discovered for block ${blockNumber}`);
      return;
    }

    const jobs: NewWithdrawalJob[] = [];
    for (const tx of txs) {
      for (const { context, adaptor } of this.options.portals) {
        // Assumes `decodeMessages` will not throw. Adaptors should swallow their own decode errors, which is most
        // likely caused by a malicious tx.
        for (const decoded of adaptor.decodeMessages(tx, context)) {
          const messageHash = computeL2ToL1MessageHash({
            l2Sender: context.l2Portal,
            l1Recipient: context.l1Portal,
            content: decoded.content,
            rollupVersion: this.options.binding.rollupVersion,
            chainId: this.options.binding.chainId,
          });

          jobs.push({
            portal: context,
            tx: {
              epochNumber: tx.epochNumber,
              checkpointNumber: tx.checkpointNumber,
              blockNumber: tx.blockNumber,
              txHash: tx.txEffect.txHash,
            },
            message: {
              ...decoded,
              messageHash,
            },
          });
        }
      }
    }

    if (jobs.length === 0) {
      return;
    }

    try {
      await this.options.store.addJobs(jobs, /* throwIfExists */ true);
    } catch (error) {
      // addJobs only throws on a duplicate/existing job, which the block guard and unique message ids
      // should already prevent. Surface it to the caller, but keep the pipeline running.
      this.log.error(`Error discovering jobs: ${error}`);
      await this.options.onError?.(error);
    }
  }

  // Re-process discovered jobs up to the current proven tip. Triggered by new blocks and by the
  // processor's periodic retry loop: a job whose build returned 'retry' must be retried even when
  // no further block event arrives.
  async processDiscovered(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const lastProvenBlock = await this.options.node.getProvenBlockNumber();
    await this.processProven({ toBlock: lastProvenBlock });
  }

  async processProven({ toBlock }: { toBlock: BlockNumber }): Promise<void> {
    if (this.stopped) {
      return;
    }
    // Coalesce concurrent triggers (block-added, block-proven, retry loop) onto one queued run so we
    // don't stack redundant scans; callers await the same promise.
    if (this.provenInFlight) {
      return this.provenInFlight;
    }
    this.provenInFlight = this.queue.put(() => this.runProcessProven(toBlock));
    try {
      await this.provenInFlight;
    } finally {
      this.provenInFlight = undefined;
    }
  }

  private async runProcessProven(toBlock: BlockNumber): Promise<void> {
    const jobs = await this.options.store.getJobs({ toBlock, statuses: ['discovered', 'retrying'] });
    if (jobs.length === 0) {
      return;
    }

    const keptJobs: WithdrawalJob[] = [];
    const failedJobs: WithdrawalJob[] = [];

    await Promise.all(
      jobs.map(async job => {
        // Jobs that are either proven or require a retry are kept.
        const keptJob = await this.tryBuildProvenJob(job);
        if (!keptJob) {
          failedJobs.push(job);
        } else {
          keptJobs.push(keptJob);
        }
      }),
    );

    await this.options.store.updateJobs(keptJobs);
    await this.options.store.deleteJobs(failedJobs);
  }

  private async tryBuildProvenJob(job: WithdrawalJob): Promise<WithdrawalJob | undefined> {
    const adaptor = this.adaptors.get(portalId(job.portal.l1Portal))!;

    let membershipWitness: L2ToL1MembershipWitness | undefined;
    let buildResult: BuildProcessDataResult;
    try {
      membershipWitness = await computeL2ToL1MembershipWitness(
        this.options.node,
        job.message.messageHash,
        job.tx.txHash,
      );

      if (!membershipWitness) {
        this.log.error(
          `Membership witness not found for proven tx ${job.tx.txHash}, withdrawal index ${job.message.withdrawalIndex}`,
        );
        // The membership witness is undefined if the message doesn't exist in the tree.
        // Return undefined to delete the job from the store.
        return undefined;
      }

      buildResult = await adaptor.buildProcessData(job.tx, job.message, job.portal);
    } catch (error) {
      // A throw computing the witness or inside the adaptor is most likely transient (network/unexpected), so
      // keep the job for a retry until it exhausts its budget.
      return this.retryOrDrop(job, `error creating proven job: ${error}`);
    }

    if (buildResult.status === 'error') {
      // If the process data can't be built, return undefined. The job should be deleted from the store.
      this.log.error(`Error building process data for job ${job.id}: ${buildResult.reason}`);
      return undefined;
    }
    if (buildResult.status === 'retry') {
      return this.retryOrDrop(job, buildResult.reason ?? 'retry requested');
    }

    const leafId = getL2ToL1MessageLeafId(membershipWitness);

    const message = {
      ...job.message,
      operationSelector: buildResult.operationSelector ?? job.message.operationSelector,
      rewardCheckpointNumber: buildResult.rewardCheckpointNumber,
      leafId,
      membershipWitness,
    };

    return {
      ...job,
      processData: buildResult.processData,
      message,
      status: 'proven',
    };
  }

  private retryOrDrop(job: WithdrawalJob, reason: string): WithdrawalJob | undefined {
    const retries = job.retries + 1;
    if (retries > this.options.maxRetries) {
      const error = new Error(`Dropping job ${job.id} after ${job.retries} retries: ${reason}`);
      this.log.error(error.message);
      void this.options.onError?.(error);
      return undefined;
    }
    this.log.info(`Job ${job.id} requires a retry (${retries}/${this.options.maxRetries}): ${reason}`);
    return { ...job, retries };
  }

  async processPruned(blockNumber: BlockNumber): Promise<void> {
    if (this.stopped) {
      return;
    }
    await this.queue.put(() => this.runProcessPruned(blockNumber));
  }

  private async runProcessPruned(blockNumber: BlockNumber): Promise<void> {
    const jobs = await this.options.store.getJobs({ fromBlock: BlockNumber(blockNumber + 1) });
    if (jobs.length === 0) {
      return;
    }

    await this.options.store.deleteJobs(jobs);
  }
}
