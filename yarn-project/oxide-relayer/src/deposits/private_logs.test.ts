import { AztecAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { TxScopedL2Log } from '@aztec/stdlib/logs';

import { describe, expect, it, jest } from '@jest/globals';

import { computePublisherTag, fetchPublisherDepositLogs } from './private_logs.js';

function logAt(blockNumber: number): TxScopedL2Log {
  return { blockNumber } as unknown as TxScopedL2Log;
}

function fakeNode(pages: TxScopedL2Log[][]): { node: AztecNode; calls: jest.Mock } {
  const calls = jest.fn((_tags: unknown, page: number = 0) => Promise.resolve([pages[page] ?? []]));
  return { node: { getPrivateLogsByTags: calls } as unknown as AztecNode, calls: calls as unknown as jest.Mock };
}

describe('fetchPublisherDepositLogs', () => {
  const l2Publisher = AztecAddress.fromBigInt(123n);

  it('computes a stable tag-0 siloed tag for the publisher', async () => {
    const a = await computePublisherTag(l2Publisher);
    const b = await computePublisherTag(l2Publisher);
    expect(a.equals(b)).toBe(true);
  });

  it('filters to (fromBlock, toBlock] and sorts by block', async () => {
    const { node } = fakeNode([[logAt(5), logAt(15), logAt(25), logAt(10)]]);
    const logs = await fetchPublisherDepositLogs(node, {
      l2Publisher,
      fromBlock: 8,
      toBlock: 20,
      referenceBlock: undefined,
    });
    expect(logs.map(l => l.blockNumber)).toEqual([10, 15]);
  });

  it('pages until a short page is returned', async () => {
    const fullPage = Array.from({ length: 10 }, (_, i) => logAt(i + 1));
    const { node, calls } = fakeNode([fullPage, [logAt(11), logAt(12)]]);
    const logs = await fetchPublisherDepositLogs(node, {
      l2Publisher,
      fromBlock: 0,
      toBlock: 100,
      referenceBlock: undefined,
    });
    expect(logs).toHaveLength(12);
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it('propagates a reorg error from the reference block guard', async () => {
    const node = {
      getPrivateLogsByTags: jest.fn(() =>
        Promise.reject(new Error('Block not found in the node. This might indicate a reorg has occurred.')),
      ),
    } as unknown as AztecNode;
    await expect(
      fetchPublisherDepositLogs(node, { l2Publisher, fromBlock: 0, toBlock: 10, referenceBlock: undefined }),
    ).rejects.toThrow(/reorg/);
  });
});
