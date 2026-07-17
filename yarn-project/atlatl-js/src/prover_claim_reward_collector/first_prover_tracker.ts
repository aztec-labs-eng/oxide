import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { maxBigint, minBigint } from '@aztec/foundation/bigint';
import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';
import { Logger, createLogger } from '@aztec/foundation/log';
import { SerialQueue } from '@aztec/foundation/queue';
import { RunningPromise } from '@aztec/foundation/running-promise';
import { Checkpoint } from '@aztec/stdlib/checkpoint';
import { AztecNode } from '@aztec/stdlib/interfaces/server';

import { FirstProverRecordedEvent, PoolContract } from '@oxide/l1-contracts/pool.js';

import { getFullCheckpoints } from '../node_block_stream_source.js';
import { ProverClaimStore } from './store.js';

export interface CapturedRange {
  epoch: EpochNumber;
  rangeStartCheckpoint: CheckpointNumber;
  // The proven prefix `[epochStart, captured]`. Its length is the sub-epoch proof length, and the
  // subset at or above `rangeStartCheckpoint` is the prover's newly-claimable checkpoints.
  epochCheckpoints: Checkpoint[];
}

export interface FirstProverHandlers {
  onRange(range: CapturedRange): Promise<void>;
}

export interface FirstProverTrackerOptions {
  proverId: EthAddress;
  pool: PoolContract;
  rollup: RollupContract;
  node: AztecNode;
  store: ProverClaimStore;
  /** First L1 block to scan FirstProverRecorded events from. */
  fromBlock: bigint;
  /** Only act on events buried at least this many L1 blocks, so shallow reorgs never reach us. */
  confirmations: bigint;
  /** Max L1 blocks scanned per poll; while more than this remain, polls run back-to-back to catch up. */
  maxBlockRange: bigint;
  /** Wait between polls once caught up to the confirmed head. */
  pollIntervalMs: number;
  log?: Logger;
}

export class FirstProverTracker {
  private readonly log: Logger;
  private readonly runner: RunningPromise;
  private readonly queue = new SerialQueue();
  // The last processed L1 block number.
  private cursor: bigint;
  // Highest captured checkpoint by any prover seen so far.
  private highestCaptured = CheckpointNumber(0);
  private handlers?: FirstProverHandlers;
  private stopped = false;

  constructor(private readonly options: FirstProverTrackerOptions) {
    this.log = options.log ?? createLogger('atlatl:first-prover-tracker');
    this.cursor = options.fromBlock - 1n;
    this.runner = new RunningPromise(() => this.poll(), this.log, options.pollIntervalMs);
  }

  async start(handlers: FirstProverHandlers): Promise<void> {
    if (this.handlers) {
      throw new Error('FirstProverTracker already started');
    }
    this.handlers = handlers;

    // Clamp the cursor to the confirmed head so the scan does not touch blocks a shallow reorg can still change.
    const head = await this.options.pool.client.getBlockNumber();
    this.cursor = minBigint(this.cursor, maxBigint(head - this.options.confirmations, -1n));

    const lastProcessed = await this.options.store.getLastProcessedCheckpoint();
    if (lastProcessed === undefined) {
      // Fresh start: a capture (by any prover) before fromBlock may be the boundary for the first
      // range we emit, so seed it from the blocks below fromBlock rather than assuming none.
      this.highestCaptured = await this.highestCapturedUpTo(0n, this.cursor, this.highestCaptured);
    } else {
      const [capture] = await this.options.pool.getFirstProverRecordedEvents({
        prover: this.options.proverId,
        checkpointNumber: lastProcessed,
      });
      if (!capture) {
        throw new Error(`No FirstProverRecorded event found for last processed checkpoint ${lastProcessed}`);
      }
      if (this.cursor > capture.l1BlockNumber) {
        this.log.warn(
          `fromBlock ${this.options.fromBlock} is past the resume point ${capture.l1BlockNumber + 1n}; ` +
            `captures in the skipped blocks only set the range boundary and their own ranges are not emitted`,
        );
        this.highestCaptured = await this.highestCapturedUpTo(capture.l1BlockNumber, this.cursor, lastProcessed);
      } else {
        this.cursor = capture.l1BlockNumber;
        this.highestCaptured = lastProcessed;
        // The scan resumes at the next block, so replay captures recorded after ours in the same L1 block:
        // ours emit their ranges, and any prover's advances the boundary for the next range.
        const sameBlock = await this.options.pool.getFirstProverRecordedEvents({
          fromBlock: this.cursor,
          toBlock: this.cursor,
        });
        this.processEvents(sameBlock.filter(e => e.checkpointNumber > lastProcessed));
      }
    }

    // Begin emitting ranges. The first poll runs immediately.
    this.queue.start();
    this.runner.start();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.runner.stop();
    await this.queue.cancel();
  }

  private async highestCapturedUpTo(
    fromBlock: bigint,
    toBlock: bigint,
    floor: CheckpointNumber,
  ): Promise<CheckpointNumber> {
    if (toBlock < fromBlock) {
      return floor;
    }
    // A capture only sets the boundary if it can share an epoch with one we later emit, and emitRange clamps any
    // older boundary to the epoch start. Same-epoch captures land within the epoch's proving lifetime, so stop the
    // backward scan once a chunk's top block predates that lifetime.
    const [epochDuration, slotDuration, proofSubmissionEpochs] = await Promise.all([
      this.options.rollup.getEpochDuration(),
      this.options.rollup.getSlotDuration(),
      this.options.rollup.getProofSubmissionEpochs(),
    ]);
    const lifetimeSeconds = BigInt(epochDuration * slotDuration * (2 + proofSubmissionEpochs));
    const topTs = (await this.options.pool.client.getBlock({ blockNumber: toBlock })).timestamp;
    const floorTs = topTs - lifetimeSeconds;

    for (let to = toBlock; to >= fromBlock; to -= this.options.maxBlockRange) {
      const toTs = to === toBlock ? topTs : (await this.options.pool.client.getBlock({ blockNumber: to })).timestamp;
      if (toTs < floorTs) {
        return floor;
      }
      const from = maxBigint(to - this.options.maxBlockRange + 1n, fromBlock);
      const captures = await this.options.pool.getFirstProverRecordedEvents({ fromBlock: from, toBlock: to });
      if (captures.length > 0) {
        const highest = captures[captures.length - 1].checkpointNumber;
        return highest > floor ? highest : floor;
      }
    }
    return floor;
  }

  private async poll(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const head = await this.options.pool.client.getBlockNumber();
    const safeHead = head - this.options.confirmations;
    if (safeHead <= this.cursor) {
      return;
    }

    // Scan at most `maxBlockRange` per poll.
    const toBlock = minBigint(this.cursor + this.options.maxBlockRange, safeHead);

    const events = await this.options.pool.getFirstProverRecordedEvents({ fromBlock: this.cursor + 1n, toBlock });
    this.processEvents(events);
    this.cursor = toBlock;

    // If the confirmed head is still ahead we re-run immediately to catch up.
    if (toBlock < safeHead) {
      void this.runner.trigger();
    }
  }

  private processEvents(events: FirstProverRecordedEvent[]): void {
    // Captures are strictly ascending on-chain. Validate the whole batch before mutating any state, so a bad
    // batch (deep reorg, out-of-order logs from the RPC) throws with no side effects and the retry is clean.
    let prev = this.highestCaptured;
    for (const { checkpointNumber } of events) {
      if (checkpointNumber <= prev) {
        throw new Error(`Events not in ascending order: ${prev} <= ${checkpointNumber}. This should not happen.`);
      }
      prev = checkpointNumber;
    }

    // Enqueue our captures for processing.
    for (const { checkpointNumber, prover } of events) {
      if (prover.equals(this.options.proverId)) {
        // Each range's boundary is the previous capture by any prover.
        this.enqueueRange(checkpointNumber, this.highestCaptured);
      }
      this.highestCaptured = checkpointNumber;
    }
  }

  private enqueueRange(captured: CheckpointNumber, lastCaptured: CheckpointNumber): void {
    this.queue
      .put(() => this.emitRange(captured, lastCaptured))
      .catch(error => {
        this.log.error(`Failed to process captured range ${captured}: ${error}`);
        // Halt so progress never advances past a failed range; a restart resumes from the persisted checkpoint.
        void this.stop();
      });
  }

  private async emitRange(captured: CheckpointNumber, lastCaptured: CheckpointNumber): Promise<void> {
    if (this.stopped) {
      return;
    }
    const epoch = await this.options.rollup.getEpochNumberForCheckpoint(captured);
    const prefix = (await this.options.node.getCheckpointsData({ epoch })).filter(
      data => data.checkpointNumber <= captured,
    );
    // The capture is on-chain, so the proven prefix must exist. Missing or short data means the node lags L1;
    // throw so the queue halts and a restart retries from the persisted checkpoint, never skipping a capture.
    if (prefix.length === 0 || prefix[prefix.length - 1].checkpointNumber !== captured) {
      throw new Error(`Node has no checkpoint data for epoch ${epoch} up to ${captured}; retry once it catches up`);
    }
    const epochStart = prefix[0].checkpointNumber;
    const epochCheckpoints = await getFullCheckpoints(this.options.node, epochStart, prefix.length);
    if (epochCheckpoints[epochCheckpoints.length - 1]?.number !== captured) {
      throw new Error(`Published checkpoints for epoch ${epoch} do not reach ${captured}; retry once node catches up`);
    }

    const rangeStartCheckpoint = CheckpointNumber(lastCaptured >= epochStart ? lastCaptured + 1 : epochStart);

    const range: CapturedRange = { epoch, rangeStartCheckpoint, epochCheckpoints };
    this.log.info(`Captured ${epoch}:[${rangeStartCheckpoint}, ${captured}] for prover ${this.options.proverId}`);
    await this.handlers!.onRange(range);
  }
}
