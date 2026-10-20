import { describe, expect, it, jest } from '@jest/globals';
import type { PublicClient } from 'viem';

import { readResolverOperatorHistory } from './resolver_operator_history.js';

const registry = '0x1111111111111111111111111111111111111111';
const owner = '0x2222222222222222222222222222222222222222';
const entry = {
  publicKey: { x: 1n, y: 2n },
  l2Address: `0x${'11'.repeat(32)}`,
  url: 'https://resolver.example',
  oxidePortal: '0x3333333333333333333333333333333333333333',
};
const event = (blockNumber: bigint, logIndex: number, l2Address = entry.l2Address) => ({
  args: { resolverOperator: owner, entry: { ...entry, l2Address } },
  blockNumber,
  logIndex,
  removed: false,
});

describe('readResolverOperatorHistory', () => {
  it('retains overwritten entries and sender rotations in chain order without reading current storage', async () => {
    const old = event(1n, 0);
    const rotated = event(2n, 1, `0x${'22'.repeat(32)}`);
    const replacement = {
      ...event(2n, 2),
      args: { resolverOperator: owner, entry: { ...entry, oxidePortal: registry } },
    };
    const getContractEvents = jest.fn((_request: unknown) => Promise.resolve([replacement, old, rotated]));
    const records = await readResolverOperatorHistory({ getContractEvents } as unknown as PublicClient, registry, {
      fromBlock: 1n,
      toBlock: 2n,
    });
    expect(records.map(record => record.entry)).toEqual([old.args.entry, rotated.args.entry, replacement.args.entry]);
    expect(records.map(record => record.owner)).toEqual([owner, owner, owner]);
    expect(getContractEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        address: registry,
        eventName: 'ResolverOperatorUpdated',
        fromBlock: 1n,
        toBlock: 2n,
        strict: true,
      }),
    );
  });

  it('bounds every request and covers both ends of a wide range', async () => {
    const getContractEvents = jest.fn((_request: unknown) => Promise.resolve([]));
    await readResolverOperatorHistory({ getContractEvents } as unknown as PublicClient, registry, {
      fromBlock: 7n,
      toBlock: 20_007n,
    });
    expect(
      getContractEvents.mock.calls.map(([request]) => {
        const { fromBlock, toBlock } = request as { fromBlock: bigint; toBlock: bigint };
        return [fromBlock, toBlock];
      }),
    ).toEqual([
      [7n, 10_006n],
      [10_007n, 20_006n],
      [20_007n, 20_007n],
    ]);
  });

  it('propagates RPC errors instead of returning incomplete history', async () => {
    const getContractEvents = jest.fn((_request: unknown) => Promise.reject(new Error('RPC unavailable')));
    await expect(
      readResolverOperatorHistory({ getContractEvents } as unknown as PublicClient, registry, {
        fromBlock: 1n,
        toBlock: 2n,
      }),
    ).rejects.toThrow('RPC unavailable');
  });

  it('ignores removed logs', async () => {
    const getContractEvents = jest.fn((_request: unknown) => Promise.resolve([{ ...event(1n, 0), removed: true }]));
    await expect(
      readResolverOperatorHistory({ getContractEvents } as unknown as PublicClient, registry, {
        fromBlock: 1n,
        toBlock: 2n,
      }),
    ).resolves.toEqual([]);
  });
});
