import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import { CapturedRange, FirstProverTracker } from './first_prover_tracker.js';
import { ProverClaimStore } from './store.js';

interface Recorded {
  checkpointNumber: CheckpointNumber;
  prover: EthAddress;
  l1BlockNumber: bigint;
}

// The epoch model shared by every test: epoch 0 holds checkpoints 1..EPOCH_LEN.
const EPOCH_LEN = 10;

describe('FirstProverTracker resume', () => {
  let ours: EthAddress;
  let other: EthAddress;

  beforeEach(() => {
    ours = EthAddress.random();
    other = EthAddress.random();
  });

  let tracker: FirstProverTracker | undefined;
  afterEach(async () => {
    await tracker?.stop();
    tracker = undefined;
  });

  const capture = (checkpoint: number, prover: EthAddress, block: bigint): Recorded => ({
    checkpointNumber: CheckpointNumber(checkpoint),
    prover,
    l1BlockNumber: block,
  });

  // Serves FirstProverRecorded events from a pre-sorted list, filtered like the real Pool query. Every event
  // query's args are pushed to `recordedQueries` so a test can inspect the scan. getBlock maps block -> timestamp
  // 1:1, so a timestamp lifetime bound translates to the same number of blocks.
  const makePool = (events: Recorded[], head: bigint) => {
    const recordedQueries: any[] = [];
    let currentHead = head;
    return {
      recordedQueries,
      setHead: (n: bigint) => {
        currentHead = n;
      },
      client: {
        getBlockNumber: () => Promise.resolve(currentHead),
        getBlock: ({ blockNumber }: any) => Promise.resolve({ timestamp: blockNumber }),
      },
      getFirstProverRecordedEvents: (args: any) => {
        recordedQueries.push(args);
        const { prover, checkpointNumber, fromBlock, toBlock } = args;
        return Promise.resolve(
          events.filter(
            e =>
              (prover === undefined || e.prover.equals(prover)) &&
              (checkpointNumber === undefined || e.checkpointNumber === checkpointNumber) &&
              (fromBlock === undefined || e.l1BlockNumber >= fromBlock) &&
              (toBlock === undefined || e.l1BlockNumber <= toBlock),
          ),
        );
      },
    } as any;
  };

  // lifetime = epochDuration(4) * slotDuration(10) * (2 + proofSubmissionEpochs(1)) = 120s = 120 blocks here.
  const rollup = {
    getEpochNumberForCheckpoint: () => Promise.resolve(EpochNumber(0)),
    getEpochDuration: () => Promise.resolve(4),
    getSlotDuration: () => Promise.resolve(10),
    getProofSubmissionEpochs: () => Promise.resolve(1),
  } as any;

  const node = {
    getCheckpointsData: ({ epoch: _epoch }: any) =>
      Promise.resolve(Array.from({ length: EPOCH_LEN }, (_, i) => ({ checkpointNumber: CheckpointNumber(i + 1) }))),
    getCheckpoints: (start: CheckpointNumber, length: number) =>
      Promise.resolve(
        Array.from({ length }, (_, i) => ({
          archive: undefined,
          header: undefined,
          blocks: [],
          number: CheckpointNumber(start + i),
          feeAssetPriceModifier: 0n,
        })),
      ),
  } as any;

  const makeStore = (lastProcessed?: number) => {
    let value = lastProcessed === undefined ? undefined : CheckpointNumber(lastProcessed);
    return {
      getLastProcessedCheckpoint: () => Promise.resolve(value),
      setLastProcessedCheckpoint: (c: CheckpointNumber) => {
        value = c;
        return Promise.resolve();
      },
    } as unknown as ProverClaimStore;
  };

  interface StartOptions {
    events: Recorded[];
    head: bigint;
    store: ProverClaimStore;
    fromBlock: bigint;
    maxBlockRange?: bigint;
  }

  const newTracker = (options: StartOptions) =>
    new FirstProverTracker({
      proverId: ours,
      pool: makePool(options.events, options.head),
      rollup,
      node,
      store: options.store,
      fromBlock: options.fromBlock,
      confirmations: 0n,
      maxBlockRange: options.maxBlockRange ?? 10_000n,
      pollIntervalMs: 10,
    });

  // Start the tracker and resolve once it has emitted `count` ranges, returning them in emission order.
  const collectRanges = async (options: StartOptions, count: number): Promise<CapturedRange[]> => {
    const ranges: CapturedRange[] = [];
    let resolve!: () => void;
    const emitted = new Promise<void>(r => (resolve = r));

    tracker = newTracker(options);
    await tracker.start({
      onRange: range => {
        ranges.push(range);
        if (ranges.length >= count) {
          resolve();
        }
        return Promise.resolve();
      },
    });
    await emitted;
    return ranges;
  };

  const firstRange = async (options: StartOptions): Promise<CapturedRange> => (await collectRanges(options, 1))[0];

  it('excludes another prover who captured a higher checkpoint in the same L1 block as our last processed capture', async () => {
    // Shutdown state: block 100 recorded our capture at 3, then another prover at 5; we persisted 3.
    const events = [capture(3, ours, 100n), capture(5, other, 100n), capture(8, ours, 200n)];

    const range = await firstRange({ events, head: 1000n, store: makeStore(3), fromBlock: 0n });

    // The next range must start above the other prover's exclusive [4, 5], not at 4.
    expect(range.epoch).toBe(0);
    expect(range.rangeStartCheckpoint).toBe(6);
  });

  it('resumes from our own progress when no other prover shared the last processed block', async () => {
    const events = [capture(3, ours, 100n), capture(8, ours, 200n)];

    const range = await firstRange({ events, head: 1000n, store: makeStore(3), fromBlock: 0n });

    expect(range.rangeStartCheckpoint).toBe(4);
  });

  it('scans back through the resume block when fromBlock is configured past it', async () => {
    // Same same-block race, but fromBlock is set beyond the resume point so start() rescans the gap.
    const events = [capture(3, ours, 100n), capture(5, other, 100n), capture(8, ours, 200n)];

    const range = await firstRange({ events, head: 1000n, store: makeStore(3), fromBlock: 150n });

    expect(range.rangeStartCheckpoint).toBe(6);
  });

  it('seeds the boundary from a live capture by another prover on a fresh start', async () => {
    const events = [capture(5, other, 100n), capture(8, ours, 200n)];

    const range = await firstRange({ events, head: 1000n, store: makeStore(), fromBlock: 0n });

    expect(range.rangeStartCheckpoint).toBe(6);
  });

  it('re-emits our own later capture recorded after our persisted one in the same L1 block', async () => {
    // Block 100 recorded ours@3, other@5, ours@7; block 200 recorded ours@9. We persisted 3.
    const events = [capture(3, ours, 100n), capture(5, other, 100n), capture(7, ours, 100n), capture(9, ours, 200n)];

    const ranges = await collectRanges({ events, head: 1000n, store: makeStore(3), fromBlock: 0n }, 2);

    // Replay of block 100 re-emits ours@7 above the other prover's boundary; the poll then emits ours@9.
    expect(ranges).toHaveLength(2);
    expect(ranges[0].rangeStartCheckpoint).toBe(6);
    expect(ranges[0].epochCheckpoints.at(-1)!.number).toBe(7);
    expect(ranges[1].rangeStartCheckpoint).toBe(8);
    expect(ranges[1].epochCheckpoints.at(-1)!.number).toBe(9);
  });

  it('bounds the fresh-start backward scan to the epoch proving lifetime', async () => {
    // Fresh store, no captures ever, and fromBlock configured far above genesis. The backward seed scan must
    // stop once past the 120-block lifetime instead of walking down to block 0.
    const fromBlock = 100_000n;
    const pool = makePool([], 101_000n);
    tracker = new FirstProverTracker({
      proverId: ours,
      pool,
      rollup,
      node,
      store: makeStore(),
      fromBlock,
      confirmations: 0n,
      maxBlockRange: 50n,
      pollIntervalMs: 1_000_000,
    });
    await tracker.start({ onRange: () => Promise.resolve() });

    // Backward chunks are the queries reaching below fromBlock; they must not approach genesis and must be few.
    const backwardFromBlocks = pool.recordedQueries
      .filter((q: any) => q.fromBlock !== undefined && q.fromBlock < fromBlock)
      .map((q: any) => q.fromBlock);
    expect(backwardFromBlocks.length).toBeLessThan(10);
    expect(Math.min(...backwardFromBlocks.map(Number))).toBeGreaterThanOrEqual(Number(fromBlock - 1n - 120n - 50n));

    await tracker.stop();
  });

  it('emits no ranges when an event batch is not strictly ascending', async () => {
    // Out-of-order captures (bad RPC / deep reorg): ours@5 in block 300 then ours@4 in block 301.
    const events = [capture(5, ours, 300n), capture(4, ours, 301n)];

    let called = false;
    tracker = newTracker({ events, head: 1000n, store: makeStore(), fromBlock: 0n });
    await tracker.start({
      onRange: () => {
        called = true;
        return Promise.resolve();
      },
    });

    await new Promise(r => setTimeout(r, 150));
    expect(called).toBe(false);
  });

  it('rescans the unconfirmed startup window once it confirms', async () => {
    // fromBlock 1000 sits within confirmations(15) of head 1010, so the confirmed head is 995. Our capture at
    // block 997 is inside the reorgable window (995, 1000): the seed must not read it, and the poll must pick it
    // up once it buries confirmations-deep.
    const events = [capture(7, ours, 997n)];
    const pool = makePool(events, 1010n);
    tracker = new FirstProverTracker({
      proverId: ours,
      pool,
      rollup,
      node,
      store: makeStore(),
      fromBlock: 1000n,
      confirmations: 15n,
      maxBlockRange: 10_000n,
      pollIntervalMs: 10,
    });

    let range: CapturedRange | undefined;
    await tracker.start({
      onRange: r => {
        range = r;
        return Promise.resolve();
      },
    });

    // Block 997 is not yet confirmed, so nothing emits and the seed never queried past the confirmed head 995.
    await new Promise(r => setTimeout(r, 50));
    expect(range).toBeUndefined();
    for (const q of pool.recordedQueries) {
      if (q.toBlock !== undefined) {
        expect(q.toBlock).toBeLessThanOrEqual(995n);
      }
    }

    // Advance the head so 997 buries 15 deep (safeHead 998); the poll now rescans the clamped-off window.
    pool.setHead(1013n);
    while (range === undefined) {
      await new Promise(r => setTimeout(r, 10));
    }
    expect(range.rangeStartCheckpoint).toBe(1);
    expect(range.epochCheckpoints.at(-1)!.number).toBe(7);
  });

  it('floors the startup clamp at genesis on a chain younger than confirmations', async () => {
    // Head 5 with confirmations 15 makes the confirmed head negative; the cursor must floor at -1 so no scan
    // query ever starts below block 0.
    const events = [capture(3, ours, 2n)];
    const pool = makePool(events, 5n);
    tracker = new FirstProverTracker({
      proverId: ours,
      pool,
      rollup,
      node,
      store: makeStore(),
      fromBlock: 100n,
      confirmations: 15n,
      maxBlockRange: 10_000n,
      pollIntervalMs: 10,
    });

    let range: CapturedRange | undefined;
    await tracker.start({
      onRange: r => {
        range = r;
        return Promise.resolve();
      },
    });

    // Advance the head so block 2 buries 15 deep (safeHead 5); the poll scans from genesis.
    pool.setHead(20n);
    while (range === undefined) {
      await new Promise(r => setTimeout(r, 10));
    }
    expect(range.rangeStartCheckpoint).toBe(1);
    expect(range.epochCheckpoints.at(-1)!.number).toBe(3);
    for (const q of pool.recordedQueries) {
      if (q.fromBlock !== undefined) {
        expect(q.fromBlock).toBeGreaterThanOrEqual(0n);
      }
    }
  });
});
