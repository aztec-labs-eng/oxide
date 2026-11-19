import { Fr } from '@aztec-labs/foundation/curves/bn254';

import { describe, expect, it } from '@jest/globals';

import { inboxMessageLog } from './l1_to_l2_history.js';

describe('inboxMessageLog', () => {
  it('finds a message without reading the L1 blocks before the merge, which many RPCs have pruned', async () => {
    const latest = 24_000_000n;
    const earliestServed = 15_500_000n;
    const sentIn = 23_985_000n;
    const hash = Fr.random();
    const client = {
      getBlockNumber: () => Promise.resolve(latest),
      getBlock: ({ blockNumber }: { blockNumber: bigint }) =>
        blockNumber < earliestServed
          ? Promise.reject(new Error(`pruned history unavailable: requested ${blockNumber}`))
          : Promise.resolve({ timestamp: blockNumber * 12n }),
      getLogs: ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
        Promise.resolve(
          fromBlock <= sentIn && sentIn <= toBlock ? [{ args: { hash: hash.toString(), message: { index: 5n } } }] : [],
        ),
    } as unknown as Parameters<typeof inboxMessageLog>[0];

    const log = inboxMessageLog(client, '0x603b06cecc1d537aad83f1d46651e32014c5b6ad');

    await expect(log.getMessageHash(5n, (sentIn + 4_000n) * 12n + 6n)).resolves.toEqual(hash);
  });
});
