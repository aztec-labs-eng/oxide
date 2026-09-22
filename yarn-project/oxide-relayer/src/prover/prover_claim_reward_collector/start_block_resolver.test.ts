import { describe, expect, it } from '@jest/globals';

import { resolveStartBlock } from './start_block_resolver.js';

describe('resolveStartBlock', () => {
  const ROUNDABOUT_SIZE = 9;

  // Serves one L1 second per block, so a timestamp floor translates to the same block number. Every probed block
  // is pushed to `probes`.
  const makeClient = (head: bigint) => {
    const probes: bigint[] = [];
    return {
      probes,
      getBlockNumber: () => Promise.resolve(head),
      getBlock: ({ blockNumber }: any) => {
        probes.push(blockNumber);
        return Promise.resolve({ timestamp: blockNumber });
      },
    } as any;
  };

  // Slot k starts at timestamp k * 10, an epoch holds 4 slots, and `checkpointSlots` maps a checkpoint to its
  // slot. Every pinned rollup read is pushed to `calls`.
  const makeRollup = (pending: number, checkpointSlots: Record<number, number>) => {
    const calls: any[] = [];
    return {
      calls,
      getCheckpointNumber: (opts: any) => {
        calls.push(['getCheckpointNumber', opts]);
        return Promise.resolve(pending);
      },
      getEpochDuration: () => Promise.resolve(4),
      getCheckpoint: (n: number, opts: any) => {
        calls.push(['getCheckpoint', n, opts]);
        return Promise.resolve({ slotNumber: checkpointSlots[n] });
      },
      getEpochNumberForSlotNumber: (s: number) => Promise.resolve(Math.floor(s / 4)),
      getTimestampForSlot: (s: number) => Promise.resolve(BigInt(s) * 10n),
    } as any;
  };

  // Pending 20 puts the oldest readable checkpoint at 20 - 9 + 1 = 12. Its slot 50 sits in epoch 12, whose first
  // slot 48 starts at timestamp 480: the floor. The chain checkpoints once per ~4 slots — the pace the old
  // wall-clock heuristic misjudged.
  const makeSlowRollup = () => makeRollup(20, { 12: 50 });

  it('returns the first probe at or below the floor', async () => {
    const client = makeClient(1000n);

    // The step reaches below the floor of 480 on its own, so one probe below the head is enough.
    const opts = { client, rollup: makeSlowRollup(), roundaboutSize: ROUNDABOUT_SIZE, maxBlockRange: 600n };
    expect(await resolveStartBlock(opts)).toBe(400n);
    expect(client.probes).toEqual([400n]);
  });

  it('steps back until it is past the floor when one step is not enough', async () => {
    const client = makeClient(1000n);

    // Blocks 800 and 600 are still above the floor of 480; 400 is the first one at or below it.
    const opts = { client, rollup: makeSlowRollup(), roundaboutSize: ROUNDABOUT_SIZE, maxBlockRange: 200n };
    expect(await resolveStartBlock(opts)).toBe(400n);
    expect(client.probes).toEqual([800n, 600n, 400n]);
  });

  it('floors at the rollup genesis on a young chain', async () => {
    const client = makeClient(30n);

    // With pending 3 every checkpoint is readable, so the oldest clamps to genesis checkpoint 0 at slot 0.
    const rollup = makeRollup(3, { 0: 0 });
    expect(await resolveStartBlock({ client, rollup, roundaboutSize: ROUNDABOUT_SIZE, maxBlockRange: 50n })).toBe(0n);
  });

  it('pins the pending read and the log read to the same block', async () => {
    const client = makeClient(1000n);
    const rollup = makeSlowRollup();

    await resolveStartBlock({ client, rollup, roundaboutSize: ROUNDABOUT_SIZE, maxBlockRange: 600n });

    expect(rollup.calls).toContainEqual(['getCheckpointNumber', { blockNumber: 1000n }]);
    expect(rollup.calls).toContainEqual(['getCheckpoint', 12, { blockNumber: 1000n }]);
  });
});
