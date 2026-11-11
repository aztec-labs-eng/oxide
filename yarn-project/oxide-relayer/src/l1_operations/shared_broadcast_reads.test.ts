import { BlockHash } from '@aztec-labs/stdlib/block';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { describe, expect, it, jest } from '@jest/globals';

import { type BroadcastInclusion, MAX_KEPT_BROADCAST_READS, SharedBroadcastReads } from './shared_broadcast_reads.js';

function inclusion(l2BlockNumber = 5n): BroadcastInclusion {
  return { txHash: TxHash.random(), l2BlockNumber, l2BlockHash: BlockHash.random() };
}

/** A node that serves a new object for each read. It serves the tx effect of the block `servedBlock` names. */
function fakeNode() {
  const served = { blockOf: (_txHash: TxHash): BlockHash | undefined => undefined };
  const node = {
    getTxByHash: jest.fn((txHash: TxHash) => Promise.resolve<object | undefined>({ tx: txHash.toString() })),
    getTxEffect: jest.fn((txHash: TxHash) => {
      const l2BlockHash = served.blockOf(txHash);
      return Promise.resolve<object | undefined>(l2BlockHash && { l2BlockHash });
    }),
  };
  return { node, served, reads: new SharedBroadcastReads(node as any) };
}

describe('SharedBroadcastReads', () => {
  describe('a broadcast tx', () => {
    it('is fetched once, for each reader and each block that includes it', async () => {
      const { node, reads } = fakeNode();
      const first = inclusion();
      const tx = await reads.getTx(first);

      await expect(reads.getTx(first)).resolves.toBe(tx);
      // The tx hash names the content of the tx, so another block has the same tx.
      await expect(reads.getTx({ ...first, l2BlockNumber: 8n, l2BlockHash: BlockHash.random() })).resolves.toBe(tx);
      expect(node.getTxByHash).toHaveBeenCalledTimes(1);

      await expect(reads.getTx(inclusion())).resolves.not.toBe(tx);
      expect(node.getTxByHash).toHaveBeenCalledTimes(2);
    });

    it('is fetched again while the node does not have it', async () => {
      const { node, reads } = fakeNode();
      const broadcast = inclusion();
      node.getTxByHash.mockResolvedValueOnce(undefined);

      await expect(reads.getTx(broadcast)).resolves.toBeUndefined();
      await expect(reads.getTx(broadcast)).resolves.toBeDefined();
      expect(node.getTxByHash).toHaveBeenCalledTimes(2);
    });
  });

  describe('a tx effect', () => {
    it('is read once for the block that the log names', async () => {
      const { node, served, reads } = fakeNode();
      const broadcast = inclusion();
      served.blockOf = () => broadcast.l2BlockHash;
      const txEffect = await reads.getTxEffect(broadcast);

      await expect(reads.getTxEffect(broadcast)).resolves.toBe(txEffect);
      expect(node.getTxEffect).toHaveBeenCalledTimes(1);
    });

    it('is read again for another block that includes the tx', async () => {
      const { node, served, reads } = fakeNode();
      const broadcast = inclusion();
      served.blockOf = () => broadcast.l2BlockHash;
      const txEffect = await reads.getTxEffect(broadcast);

      const includedAgain = { ...broadcast, l2BlockNumber: 8n, l2BlockHash: BlockHash.random() };
      served.blockOf = () => includedAgain.l2BlockHash;
      await expect(reads.getTxEffect(includedAgain)).resolves.not.toBe(txEffect);
      expect(node.getTxEffect).toHaveBeenCalledTimes(2);
    });

    it('is not kept when the node serves the tx effect of another block', async () => {
      const { node, served, reads } = fakeNode();
      const broadcast = inclusion();
      const otherBlock = BlockHash.random();
      served.blockOf = () => otherBlock;

      await expect(reads.getTxEffect(broadcast)).resolves.toEqual({ l2BlockHash: otherBlock });
      served.blockOf = () => broadcast.l2BlockHash;
      await expect(reads.getTxEffect(broadcast)).resolves.toEqual({ l2BlockHash: broadcast.l2BlockHash });
      expect(node.getTxEffect).toHaveBeenCalledTimes(2);
    });

    it('is read again while the node does not have it', async () => {
      const { node, served, reads } = fakeNode();
      const broadcast = inclusion();

      await expect(reads.getTxEffect(broadcast)).resolves.toBeUndefined();
      served.blockOf = () => broadcast.l2BlockHash;
      await expect(reads.getTxEffect(broadcast)).resolves.toBeDefined();
      expect(node.getTxEffect).toHaveBeenCalledTimes(2);
    });
  });

  describe.each(['getTx', 'getTxEffect'] as const)('%s', read => {
    const nodeRead = read === 'getTx' ? 'getTxByHash' : 'getTxEffect';

    it('shares one node call between the reads that wait for the answer', async () => {
      const { node, served, reads } = fakeNode();
      const broadcast = inclusion();
      served.blockOf = () => broadcast.l2BlockHash;
      const [first, second] = await Promise.all([reads[read](broadcast), reads[read](broadcast)]);

      expect(second).toBe(first);
      expect(node[nodeRead]).toHaveBeenCalledTimes(1);
    });

    it('does not keep a failed read', async () => {
      const { node, served, reads } = fakeNode();
      const broadcast = inclusion();
      served.blockOf = () => broadcast.l2BlockHash;
      node[nodeRead].mockRejectedValueOnce(new Error('node unavailable'));

      await expect(reads[read](broadcast)).rejects.toThrow('node unavailable');
      await expect(reads[read](broadcast)).resolves.toBeDefined();
      expect(node[nodeRead]).toHaveBeenCalledTimes(2);
    });

    it('forgets the answers for the blocks that the cursor passed', async () => {
      const { node, served, reads } = fakeNode();
      const [passed, ahead] = [inclusion(5n), inclusion(6n)];
      served.blockOf = txHash => (txHash.equals(passed.txHash) ? passed.l2BlockHash : ahead.l2BlockHash);
      await reads[read](passed);
      await reads[read](ahead);
      reads.forgetThrough(5n);

      await reads[read](ahead);
      expect(node[nodeRead]).toHaveBeenCalledTimes(2);
      await reads[read](passed);
      expect(node[nodeRead]).toHaveBeenCalledTimes(3);
    });

    it('forgets all the answers when it has the maximum number', async () => {
      const { node, served, reads } = fakeNode();
      const broadcasts = Array.from({ length: MAX_KEPT_BROADCAST_READS }, () => inclusion());
      served.blockOf = txHash => broadcasts.find(broadcast => broadcast.txHash.equals(txHash))?.l2BlockHash;
      for (const broadcast of broadcasts) {
        await reads[read](broadcast);
      }
      await reads[read](broadcasts[0]);
      expect(node[nodeRead]).toHaveBeenCalledTimes(MAX_KEPT_BROADCAST_READS);

      // One more tx does not fit, so the next read of an earlier tx asks the node.
      const oneMore = inclusion();
      served.blockOf = () => oneMore.l2BlockHash;
      await reads[read](oneMore);
      await reads[read](broadcasts[0]);
      expect(node[nodeRead]).toHaveBeenCalledTimes(MAX_KEPT_BROADCAST_READS + 2);
    });
  });

  it('keeps a tx that a later block includes again until the cursor passes that block', async () => {
    const { node, reads } = fakeNode();
    const broadcast = inclusion(5n);
    await reads.getTx(broadcast);
    await reads.getTx({ ...broadcast, l2BlockNumber: 8n, l2BlockHash: BlockHash.random() });
    reads.forgetThrough(6n);

    await reads.getTx(broadcast);
    expect(node.getTxByHash).toHaveBeenCalledTimes(1);
  });
});
