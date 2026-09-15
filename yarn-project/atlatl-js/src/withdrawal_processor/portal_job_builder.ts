import { BlockNumber } from '@aztec/foundation/branded-types';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';
import { RunningPromise } from '@aztec/foundation/running-promise';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import { AztecNode } from '@aztec/stdlib/interfaces/client';
import { L2ToL1MembershipWitness, getL2ToL1MessageLeafId } from '@aztec/stdlib/messaging';

import {
  Binding,
  BuildProcessDataResult,
  DecodedMessage,
  DiscoveryCursor,
  FailedWithdrawalJob,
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
  private provenTip?: BlockNumber;
  private firstProvenRead?: Promise<BlockNumber>;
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

  async discoverJobs(cursor: DiscoveryCursor, txs: ObservedTx[]): Promise<void> {
    if (this.stopped) {
      return;
    }
    await this.queue.put(() => this.runDiscoverJobs(cursor, txs));
  }

  private async runDiscoverJobs(cursor: DiscoveryCursor, txs: ObservedTx[]): Promise<void> {
    const stored = await this.options.store.getCursor();
    if (stored !== undefined && cursor.checkpointNumber <= stored.checkpointNumber) {
      this.log.debug(`Checkpoint ${cursor.checkpointNumber} already discovered`);
      return;
    }

    const jobs: NewWithdrawalJob[] = [];
    for (const tx of txs) {
      const msgs = tx.txEffect.l2ToL1Msgs;
      // Each real L2-to-L1 message backs at most one job: `used` pairs the k-th identical log with the k-th
      // identical backing message
      const used = new Set<number>();
      for (const { context, adaptor } of this.options.portals) {
        let decodedMessages: DecodedMessage[];
        try {
          decodedMessages = adaptor.decodeMessages(tx, context);
        } catch (error) {
          // Decoding messages shouldn't throw, so surface it to the caller but keep the pipeline running.
          this.log.error(`Error decoding messages for tx ${tx.txEffect.txHash}: ${error}`);
          await this.options.onError?.(error);
          continue;
        }

        for (const decoded of decodedMessages) {
          const messageHash = computeL2ToL1MessageHash({
            l2Sender: context.l2Portal,
            l1Recipient: context.l1Portal,
            content: decoded.content,
            rollupVersion: this.options.binding.rollupVersion,
            chainId: this.options.binding.chainId,
          });

          // Adaptors decode by log tag/shape, so a tx aimed at another portal (or a forged log) can decode here
          // too. The tx's on-chain L2-to-L1 messages are the ground truth for which portal a withdrawal binds to:
          // a hash absent from them can never be proven, so skip it rather than create a job that only burns its
          // retry budget.
          const messageIndexInTx = msgs.findIndex((m, i) => !used.has(i) && m.equals(messageHash));
          if (messageIndexInTx === -1) {
            this.log.warn(
              `No L2-to-L1 message backs the log for tx ${tx.txEffect.txHash}, withdrawal index ${decoded.withdrawalIndex}`,
            );
            continue;
          }
          used.add(messageIndexInTx);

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
              messageIndexInTx,
            },
          });
        }
      }
    }

    try {
      // Persist the checkpoint's jobs (possibly none) and record the cursor atomically. The cursor guard above
      // makes a duplicate a should-never-happen; surface it to the caller but keep the pipeline running.
      await this.options.store.addJobs(cursor, jobs, /* throwIfExists */ true);
    } catch (error) {
      this.log.error(`Error discovering jobs: ${error}`);
      await this.options.onError?.(error);
    }
  }

  // Re-process discovered jobs up to the proven tip. Triggered by new blocks and by the processor's
  // periodic retry loop: a job whose build returned 'retry' must be retried even when no further block
  // event arrives. The tip is the one the last `chain-proven` event delivered; only before the first
  // event does it come from the node.
  async processDiscovered(): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (this.provenTip === undefined) {
      this.firstProvenRead ??= this.options.node.getBlockNumber('proven').catch(error => {
        this.firstProvenRead = undefined;
        throw error;
      });
      const fromNode = await this.firstProvenRead;
      this.provenTip ??= fromNode;
    }
    await this.processProven({ toBlock: this.provenTip });
  }

  async processProven({ toBlock }: { toBlock: BlockNumber }): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.provenTip = BlockNumber(Math.max(this.provenTip ?? 0, toBlock));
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

    // Every job comes back as an updated record: promoted to 'proven', kept for a retry, or tombstoned 'failed'.
    const updated = await Promise.all(jobs.map(job => this.tryBuildProvenJob(job)));
    await this.options.store.updateJobs(updated);
  }

  private async tryBuildProvenJob(job: WithdrawalJob): Promise<WithdrawalJob> {
    const adaptor = this.adaptors.get(portalId(job.portal.l1Portal))!;

    let membershipWitness: L2ToL1MembershipWitness | undefined;
    let buildResult: BuildProcessDataResult;
    try {
      membershipWitness = await this.options.node.getL2ToL1MembershipWitness(
        job.tx.txHash,
        job.message.messageHash,
        job.message.messageIndexInTx,
      );

      if (!membershipWitness) {
        // The message provably exists (validated at discovery), so an absent witness means no covering Outbox
        // root has landed for the tx's checkpoint yet, or the node's block/epoch data is still lagging. Retry.
        return this.retryOrFail(
          job,
          `membership witness not available for proven tx ${job.tx.txHash}, withdrawal index ${job.message.withdrawalIndex}`,
        );
      }

      buildResult = await adaptor.buildProcessData(job.tx, job.message, job.portal);
    } catch (error) {
      // A witness throw means the node's epoch data disagrees with the discovery-validated message index
      // (node inconsistency or a mid-reorg read); an adaptor throw is network/unexpected. Both are transient,
      // so keep the job for a retry until it exhausts its budget.
      return this.retryOrFail(job, `error creating proven job: ${error}`);
    }

    if (buildResult.status === 'error') {
      return this.fail(job, `error building process data: ${buildResult.reason}`);
    }
    if (buildResult.status === 'retry') {
      return this.retryOrFail(job, buildResult.reason ?? 'retry requested');
    }

    const leafId = getL2ToL1MessageLeafId(membershipWitness);

    const message = {
      ...job.message,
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

  private retryOrFail(job: WithdrawalJob, reason: string): WithdrawalJob {
    const retries = job.retries + 1;
    if (retries > this.options.maxRetries) {
      return this.fail(job, `after ${job.retries} retries: ${reason}`);
    }
    this.log.info(`Job ${job.id} requires a retry (${retries}/${this.options.maxRetries}): ${reason}`);
    return { ...job, retries };
  }

  private fail(job: WithdrawalJob, reason: string): FailedWithdrawalJob {
    const error = new Error(`Failing job ${job.id}: ${reason}`);
    this.log.error(error.message);
    void this.options.onError?.(error);
    return { ...job, status: 'failed', failureReason: reason };
  }

  async processPruned(agreedBlock: { number: BlockNumber }, provenBlock?: { number: BlockNumber }): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (provenBlock) {
      this.provenTip = provenBlock.number;
    } else if (this.provenTip !== undefined) {
      this.provenTip = BlockNumber(Math.min(this.provenTip, agreedBlock.number));
    }
    await this.queue.put(() => this.options.store.pruneJobs({ blockNumber: agreedBlock.number }));
  }
}
