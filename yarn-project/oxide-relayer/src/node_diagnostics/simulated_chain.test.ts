import { BlockNumber } from '@aztec/foundation/branded-types';

import { describe, expect, it } from '@jest/globals';

import { SimulatedChain } from './simulated_chain.js';

describe('SimulatedChain', () => {
  it('starts at genesis with every tip at block 0', async () => {
    const chain = await SimulatedChain.create();
    const tips = await chain.getChainTips();
    expect(chain.height).toBe(0);
    expect(tips.proposed.number).toBe(0);
    expect(tips.checkpointed.block.number).toBe(0);
    expect(tips.proven.block.number).toBe(0);
    expect(await chain.getBlockNumber()).toBe(0);
  });

  it('advances the proposed tip by the block count and lags the proven tip', async () => {
    const chain = await SimulatedChain.create({ provenLagCheckpoints: 2 });
    await chain.advance(3);
    const tips = await chain.getChainTips();
    expect(tips.proposed.number).toBe(3);
    expect(tips.checkpointed.block.number).toBe(3);
    expect(tips.checkpointed.checkpoint.number).toBe(3);
    expect(tips.proven.block.number).toBe(1);
    expect(await chain.getBlockNumber('proven')).toBe(1);
  });

  it('answers the same hashes on every read', async () => {
    const chain = await SimulatedChain.create();
    await chain.advance(2);
    const first = await chain.getChainTips();
    const second = await chain.getChainTips();
    expect(second).toEqual(first);
    const block = await chain.getBlock(BlockNumber(2));
    expect(block?.hash.toString()).toBe(first.proposed.hash);
    expect((await chain.getBlock({ hash: block!.hash }))?.number).toBe(2);
    expect((await chain.getBlock({ archive: block!.archive.root }))?.number).toBe(2);
  });

  it('serves block ranges bounded by the tip', async () => {
    const chain = await SimulatedChain.create();
    await chain.advance(3);
    const blocks = await chain.getBlocks(BlockNumber(1), 50, { includeTransactions: true });
    expect(blocks.map(block => block.number)).toEqual([1, 2, 3]);
    expect(blocks.every(block => block.body !== undefined)).toBe(true);
    expect(await chain.getBlocks(BlockNumber(4), 50)).toEqual([]);
  });

  it('groups blocks into checkpoints of the configured size', async () => {
    const chain = await SimulatedChain.create({ blocksPerCheckpoint: 2 });
    await chain.advance(4);
    const checkpoints = await chain.getCheckpoints(1 as never, 10, { includeBlocks: true });
    expect(checkpoints.map(checkpoint => checkpoint.number)).toEqual([1, 2]);
    expect(checkpoints.map(checkpoint => checkpoint.blocks!.map(block => block.number))).toEqual([
      [1, 2],
      [3, 4],
    ]);
    await expect(chain.advance(1)).rejects.toThrow('multiple of blocksPerCheckpoint');
  });

  it('timestamps when a checkpoint lands and when the proven tip reaches it', async () => {
    const chain = await SimulatedChain.create({ provenLagCheckpoints: 2 });
    const before = Date.now();
    await chain.advance(1);
    expect(chain.addedAt(1)).toBeGreaterThanOrEqual(before);
    expect(chain.provenAt(1)).toBeUndefined();
    await chain.advance(2);
    expect(chain.provenAt(1)).toBeGreaterThanOrEqual(chain.addedAt(1)!);
    expect(chain.provenAt(1)).toBeLessThanOrEqual(chain.addedAt(3)!);
    expect(chain.provenAt(2)).toBeUndefined();
  });
});
