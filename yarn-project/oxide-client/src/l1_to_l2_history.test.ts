import { Fr } from '@aztec-labs/foundation/curves/bn254';

import { describe, expect, it } from '@jest/globals';

import { inboxMessageLog } from './l1_to_l2_history.js';

describe('inboxMessageLog', () => {
  const latest = 24_000_000n;

  it.each([1n, 4_000n, 1_000_000n])(
    'finds where to start for a reference time %s L1 blocks old in at most 2·log2(age) block reads, none older than twice the age',
    async age => {
      const referenceBlock = latest - age;
      const messageBlock = referenceBlock - 500n;
      const hash = Fr.random();
      const blocksRead: bigint[] = [];
      const client = {
        getBlockNumber: () => Promise.resolve(latest),
        getBlock: ({ blockNumber }: { blockNumber: bigint }) => {
          blocksRead.push(blockNumber);
          return Promise.resolve({ timestamp: blockNumber * 12n });
        },
        getLogs: ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
          Promise.resolve(
            fromBlock <= messageBlock && messageBlock <= toBlock
              ? [{ args: { hash: hash.toString(), message: { index: 5n } } }]
              : [],
          ),
      } as unknown as Parameters<typeof inboxMessageLog>[0];

      const log = inboxMessageLog(client, '0x603b06cecc1d537aad83f1d46651e32014c5b6ad');

      await expect(log.getMessageHash(5n, referenceBlock * 12n + 6n)).resolves.toEqual(hash);
      expect(blocksRead.length).toBeLessThanOrEqual(2 * age.toString(2).length);
      expect(blocksRead.reduce((oldest, block) => (block < oldest ? block : oldest))).toBeGreaterThanOrEqual(
        referenceBlock - age,
      );
    },
  );
});
