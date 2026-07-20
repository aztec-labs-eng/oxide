import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { EthAddress } from '@aztec/foundation/eth-address';

import { beforeEach, describe, expect, it } from '@jest/globals';

import { resolveStartBlock } from './start_block_resolver.js';

interface Recorded {
  checkpointNumber: CheckpointNumber;
  prover: EthAddress;
  l1BlockNumber: bigint;
}

describe('resolveStartBlock', () => {
  let prover: EthAddress;

  beforeEach(() => {
    prover = EthAddress.random();
  });

  const capture = (checkpoint: number, block: bigint, p = prover): Recorded => ({
    checkpointNumber: CheckpointNumber(checkpoint),
    prover: p,
    l1BlockNumber: block,
  });

  const HEAD = 5000n;

  // Serves FirstProverRecorded events filtered like the real Pool query. Every query is pushed to `queries`.
  const makePool = (events: Recorded[]) => {
    const queries: any[] = [];
    return {
      queries,
      client: { getBlockNumber: () => Promise.resolve(HEAD) },
      getFirstProverRecordedEvents: (args: any = {}) => {
        queries.push(args);
        const { prover: p, checkpointNumber } = args;
        return Promise.resolve(
          events.filter(
            e =>
              (p === undefined || e.prover.equals(p)) &&
              (checkpointNumber === undefined || e.checkpointNumber === checkpointNumber),
          ),
        );
      },
    } as any;
  };

  const makeStore = (lastProcessed?: number) =>
    ({
      getLastProcessedCheckpoint: () =>
        Promise.resolve(lastProcessed === undefined ? undefined : CheckpointNumber(lastProcessed)),
    }) as any;

  it('returns 0n and issues no pool query when a checkpoint is persisted and no startCheckpoint is given', async () => {
    const pool = makePool([capture(5, 100n)]);
    const block = await resolveStartBlock({ pool, store: makeStore(5), proverId: prover });
    expect(block).toBe(0n);
    expect(pool.queries).toHaveLength(0);
  });

  it('returns the capture block for a matching startCheckpoint', async () => {
    const pool = makePool([capture(5, 100n), capture(15, 200n)]);
    const block = await resolveStartBlock({
      pool,
      store: makeStore(),
      proverId: prover,
      startCheckpoint: CheckpointNumber(15),
    });
    expect(block).toBe(200n);
  });

  it('throws when startCheckpoint has no matching capture', async () => {
    const pool = makePool([capture(5, 100n)]);
    await expect(
      resolveStartBlock({ pool, store: makeStore(), proverId: prover, startCheckpoint: CheckpointNumber(99) }),
    ).rejects.toThrow(/99/);
  });

  it('auto: returns the earliest capture block when the prover has captures', async () => {
    const pool = makePool([capture(5, 100n), capture(15, 200n), capture(25, 300n)]);
    const block = await resolveStartBlock({ pool, store: makeStore(), proverId: prover });
    expect(block).toBe(100n);
  });

  it('auto: returns the current head when the prover has no captures', async () => {
    const pool = makePool([]);
    const block = await resolveStartBlock({ pool, store: makeStore(), proverId: prover });
    expect(block).toBe(HEAD);
  });
});
