import { Fr } from '@aztec-labs/foundation/curves/bn254';

import { describe, expect, it } from '@jest/globals';

import { inboxMessageLog } from './l1_to_l2_history.js';

describe('inboxMessageLog', () => {
  const latest = 24_000_000n;

  /**
   * A chain whose block `n` has timestamp `n * secondsPerBlock`, with one Inbox message up to 500 blocks before the
   * reference block.
   */
  function makeChain(secondsPerBlock: bigint, referenceBlock: bigint) {
    const messageBlock = referenceBlock > 500n ? referenceBlock - 500n : 0n;
    const hash = Fr.random();
    const blocksRead: bigint[] = [];
    const logRanges: { fromBlock: bigint; toBlock: bigint }[] = [];
    const client = {
      getBlock: ({ blockNumber = latest }: { blockNumber?: bigint } = {}) => {
        blocksRead.push(blockNumber);
        return Promise.resolve({ number: blockNumber, timestamp: blockNumber * secondsPerBlock });
      },
      getLogs: ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        logRanges.push({ fromBlock, toBlock });
        return Promise.resolve(
          fromBlock <= messageBlock && messageBlock <= toBlock
            ? [{ args: { hash: hash.toString(), message: { index: 5n } } }]
            : [],
        );
      },
    } as unknown as Parameters<typeof inboxMessageLog>[0];
    const log = inboxMessageLog(client, '0x603b06cecc1d537aad83f1d46651e32014c5b6ad');
    return { hash, blocksRead, logRanges, find: () => log.getMessageHash(5n, referenceBlock * secondsPerBlock + 1n) };
  }

  it.each([1n, 4_000n, 1_000_000n])(
    'starts at a reference block %s L1 blocks old after at most log2(age) + 2 block reads, none before the reference block',
    async age => {
      const referenceBlock = latest - age;
      const chain = makeChain(12n, referenceBlock);

      await expect(chain.find()).resolves.toEqual(chain.hash);
      expect(chain.logRanges[0].toBlock).toBe(referenceBlock);
      expect(chain.blocksRead.length).toBeLessThanOrEqual(age.toString(2).length + 2);
      expect(chain.blocksRead.reduce((oldest, block) => (block < oldest ? block : oldest))).toBeGreaterThanOrEqual(
        referenceBlock,
      );
    },
  );

  it.each([
    [13n, latest - 4_000n],
    [2n, latest - 4_000n],
    [2n, 0n],
    [12n, latest],
  ])(
    'starts at the reference block on a chain with a block every %s seconds, for reference block %s',
    async (secondsPerBlock, referenceBlock) => {
      const chain = makeChain(secondsPerBlock, referenceBlock);

      await expect(chain.find()).resolves.toEqual(chain.hash);
      expect(chain.logRanges[0].toBlock).toBe(referenceBlock);
    },
  );
});
