import { type Logger, createLogger } from '@aztec/foundation/log';
import { sleep } from '@aztec/foundation/sleep';

import {
  type L1Submission,
  type L1SubmissionBatchSender,
  type L1SubmissionBatcher,
  L1SubmissionType,
  type ProtectTxStatus,
  type RelayerL1TxUtils,
  type SentL1Tx,
} from '@atlatl/atlatl-js';
import type { Hex } from 'viem';

const DEFAULT_STATUS_POLL_INTERVAL_MS = 1_000;

export interface RelayerL1SubmissionBatcherOptions {
  l1TxUtils: RelayerL1TxUtils;
  blockWindow: number;
  statusPollIntervalMs?: number;
  logger?: Logger;
}

interface QueuedSubmission {
  sequence: number;
  kind: L1SubmissionType;
  retry: boolean;
  submit(sender: L1SubmissionBatchSender): Promise<unknown>;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

/**
 * Coordinates every relayer L1 submission through an application-wide batch.
 *
 * Each batch is a fixed snapshot of queued work. All callbacks in that snapshot can broadcast before the batcher
 * waits for Protect to finish or drop the resulting nonce chain.
 */
export class RelayerL1SubmissionBatcher implements L1SubmissionBatcher {
  private readonly l1TxUtils: RelayerL1TxUtils;
  private readonly blockWindow: bigint;
  private readonly statusPollIntervalMs: number;
  private readonly log: Logger;
  private readonly queue: QueuedSubmission[] = [];
  private readonly stoppedSignal: Promise<void>;
  private resolveStoppedSignal = () => {};
  private worker: Promise<void> | undefined;
  private nextSequence = 0;
  private resetBeforeNextBatch = false;
  private stopped = false;

  constructor(options: RelayerL1SubmissionBatcherOptions) {
    if (!Number.isInteger(options.blockWindow) || options.blockWindow < 1) {
      throw new Error(`invalid L1 submission block window '${options.blockWindow}'`);
    }
    this.l1TxUtils = options.l1TxUtils;
    this.blockWindow = BigInt(options.blockWindow);
    this.statusPollIntervalMs = options.statusPollIntervalMs ?? DEFAULT_STATUS_POLL_INTERVAL_MS;
    this.log = options.logger ?? createLogger('oxide-relayer:l1-submission-batcher');
    this.stoppedSignal = new Promise(resolve => {
      this.resolveStoppedSignal = resolve;
    });
  }

  enqueue<T>(submission: L1Submission<T>): Promise<T> {
    if (this.stopped) {
      return Promise.reject(new Error('L1 submission batcher is stopped'));
    }

    const result = new Promise<T>((resolve, reject) => {
      this.queue.push({
        sequence: this.nextSequence++,
        kind: submission.kind,
        retry: submission.retry ?? false,
        submit: sender => submission.submit(sender),
        resolve: value => resolve(value as T),
        reject,
      });
    });
    this.startWorker();
    return result;
  }

  async stop(): Promise<void> {
    if (!this.stopped) {
      this.stopped = true;
      this.resolveStoppedSignal();
      this.rejectQueued(new Error('L1 submission batcher stopped before queued work could run'));
    }
    await this.worker;
  }

  private startWorker(): void {
    if (this.worker) {
      return;
    }
    this.worker = this.processQueue()
      .catch(error => {
        this.log.error('L1 submission batch worker failed', {
          event: 'l1_submission_batch_worker_failed',
          error: errMessage(error),
        });
        this.rejectQueued(error);
      })
      .finally(() => {
        this.worker = undefined;
        if (!this.stopped && this.queue.length > 0) {
          this.startWorker();
        }
      });
  }

  private async processQueue(): Promise<void> {
    while (!this.stopped && this.queue.length > 0) {
      // Collect callbacks enqueued in the same turn before closing this batch's fixed snapshot.
      await Promise.resolve();
      const snapshot = this.queue.splice(0);
      snapshot.sort(compareQueuedSubmissions);
      if (this.resetBeforeNextBatch) {
        this.l1TxUtils.resetNonce();
        this.resetBeforeNextBatch = false;
      }

      const sent: SentL1Tx[] = [];
      for (const submission of snapshot) {
        if (this.stopped) {
          submission.reject(new Error('L1 submission batcher stopped before queued work could run'));
          continue;
        }
        try {
          submission.resolve(await submission.submit(this.batchSender(sent)));
        } catch (error) {
          submission.reject(error);
        }
      }

      if (sent.length > 0 && !this.stopped) {
        await this.waitForBatchWindow(sent);
        this.resetBeforeNextBatch = true;
      }
    }
  }

  private batchSender(sent: SentL1Tx[]): L1SubmissionBatchSender {
    const record = (transaction: SentL1Tx): SentL1Tx => {
      sent.push(transaction);
      return transaction;
    };
    return {
      sendTransaction: async (...args) => record(await this.l1TxUtils.sendTransaction(...args)),
      sendTransactionWithGasPrice: async (...args) => record(await this.l1TxUtils.sendTransactionWithGasPrice(...args)),
    };
  }

  /**
   * Holds the next snapshot until every tx in `sent` is terminal or the block window has passed. A tx is terminal
   * once its monitor settles (mined, reverted, or locally expired). On a chain with Protect the relay reports a
   * drop before the local expiry does, so its status is read too. Without the hold, the next poll re-queues the
   * same work while the first tx is still pending, and the duplicate lands and reverts on a public mempool.
   */
  private async waitForBatchWindow(sent: SentL1Tx[]): Promise<void> {
    const expiresAfterBlock = (await this.l1TxUtils.client.getBlockNumber()) + 1n + this.blockWindow;
    const settled = new Set<Hex>();
    for (const transaction of sent) {
      const markSettled = () => {
        settled.add(transaction.txHash);
      };
      void transaction.settled.then(markSettled, markSettled);
    }
    let reportedStatusError = false;
    let reportedBlockError = false;
    while (!this.stopped) {
      if (settled.size === sent.length) {
        return;
      }
      if (this.l1TxUtils.hasProtectTxStatusEndpoint()) {
        try {
          const statuses = await Promise.all(
            sent.map(transaction => this.l1TxUtils.getProtectTxStatus(transaction.txHash)),
          );
          if (
            statuses.every(
              (status): status is ProtectTxStatus => status !== undefined && isTerminalProtectStatus(status),
            )
          ) {
            return;
          }
        } catch (error) {
          if (!reportedStatusError) {
            reportedStatusError = true;
            this.log.warn('Failed to read Protect transaction status; waiting for the block window', {
              event: 'l1_submission_batch_status_failed',
              error: errMessage(error),
            });
          }
        }
      }
      try {
        if ((await this.l1TxUtils.client.getBlockNumber()) > expiresAfterBlock) {
          return;
        }
      } catch (error) {
        if (!reportedBlockError) {
          reportedBlockError = true;
          this.log.warn('Failed to read the L1 block number while waiting for the submission window', {
            event: 'l1_submission_batch_block_read_failed',
            error: errMessage(error),
          });
        }
      }
      await Promise.race([sleep(this.statusPollIntervalMs), this.stoppedSignal]);
    }
  }

  private rejectQueued(error: Error): void {
    for (const submission of this.queue.splice(0)) {
      submission.reject(error);
    }
  }
}

function compareQueuedSubmissions(left: QueuedSubmission, right: QueuedSubmission): number {
  const rankDelta = submissionRank(left) - submissionRank(right);
  return rankDelta !== 0 ? rankDelta : left.sequence - right.sequence;
}

function submissionRank(submission: Pick<QueuedSubmission, 'kind' | 'retry'>): number {
  if (submission.retry) {
    return 0;
  }
  if (submission.kind === L1SubmissionType.SipaSweep) {
    return 1;
  }
  return 2;
}

function isTerminalProtectStatus(status: ProtectTxStatus): boolean {
  return (
    status.status === 'INCLUDED' ||
    status.status === 'FAILED' ||
    status.status === 'CANCELLED' ||
    status.isRevert === true ||
    status.simError === 'ExecutionReverted'
  );
}

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
