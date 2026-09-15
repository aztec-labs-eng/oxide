import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import type { L2BlockId } from '@aztec/stdlib/block';
import { Checkpoint } from '@aztec/stdlib/checkpoint';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';

import { TxSource } from './tx_source.js';
import type { DiscoveryCursor, ObservedTx } from './types.js';

describe('TxSource', () => {
  let checkpoints: Checkpoint[];
  let node: AztecNode;
  let txSource: TxSource;
  let observed: { cursor: DiscoveryCursor; txs: ObservedTx[] }[];

  const blockId = (number: number, hash = '0x00'): L2BlockId => ({ number: BlockNumber(number), hash });

  const checkpointedEvent = async (checkpoint: Checkpoint) => ({
    type: 'chain-checkpointed' as const,
    block: blockId(checkpoint.blocks.at(-1)!.number, (await checkpoint.blocks.at(-1)!.hash()).toString()),
    checkpoint: { number: checkpoint.number, hash: '0x00' },
  });

  // A node stub exposing only what TxSource touches once the polling stream is stopped: checkpoint
  // payload fetches, plus the genesis lookups done in start().
  const makeNode = (): AztecNode =>
    ({
      // Fixture blocks are one per checkpoint with matching numbers.
      getBlock: (n: number) =>
        Promise.resolve(n > 0 && n <= checkpoints.length ? { checkpointNumber: CheckpointNumber(n) } : undefined),
      getChainTips: () =>
        Promise.resolve({
          latest: blockId(0),
          proposed: blockId(0),
          checkpointed: { block: blockId(0), checkpoint: { number: CheckpointNumber(0), hash: '0x00' } },
          proven: { block: blockId(0), checkpoint: { number: CheckpointNumber(0), hash: '0x00' } },
          finalized: { block: blockId(0), checkpoint: { number: CheckpointNumber(0), hash: '0x00' } },
        }),
      getCheckpoints: (from: CheckpointNumber, limit: number) =>
        Promise.resolve(
          checkpoints
            .filter(cp => cp.number >= from && cp.number < from + limit)
            .map(cp => ({
              archive: cp.archive,
              header: cp.header,
              blocks: cp.blocks.map(b => ({
                archive: b.archive,
                header: b.header,
                body: b.body,
                checkpointNumber: b.checkpointNumber,
                indexWithinCheckpoint: b.indexWithinCheckpoint,
              })),
              number: cp.number,
              feeAssetPriceModifier: cp.feeAssetPriceModifier,
            })),
        ),
    }) as unknown as AztecNode;

  beforeEach(async () => {
    checkpoints = [];
    for (let i = 1; i <= 3; i++) {
      checkpoints.push(await Checkpoint.random(CheckpointNumber(i), { numBlocks: 1, startBlockNumber: i }));
    }

    observed = [];
    node = makeNode();
    txSource = new TxSource({
      binding: { rollupVersion: new Fr(1), chainId: new Fr(1), epochDuration: 32 },
      node,
      clock: { subscribe: () => () => Promise.resolve() },
    });
    await txSource.start({
      onBlocksAdded: () => {},
      onObservedTxs: (cursor, txs) => {
        observed.push({ cursor, txs });
      },
      onBlocksProven: () => {},
      onChainPruned: () => {},
    });
  });

  afterEach(async () => {
    await txSource.stop();
  });

  it('discovers every checkpoint up to the tip, not only the tip', async () => {
    // The tip advanced by three checkpoints since the last pass; the event only names the tip.
    await txSource.handleBlockStreamEvent(await checkpointedEvent(checkpoints[2]));

    expect(observed.map(o => o.cursor.checkpointNumber)).toEqual([1, 2, 3]);
    for (const [i, { txs }] of observed.entries()) {
      expect(txs.map(tx => tx.txEffect.txHash)).toEqual(checkpoints[i].blocks[0].body.txEffects.map(tx => tx.txHash));
      expect(txs.every(tx => tx.checkpointNumber === checkpoints[i].number)).toBe(true);
    }
  });

  it('does not re-observe checkpoints on a repeated or older tip event', async () => {
    await txSource.handleBlockStreamEvent(await checkpointedEvent(checkpoints[2]));
    observed = [];

    await txSource.handleBlockStreamEvent(await checkpointedEvent(checkpoints[2]));
    await txSource.handleBlockStreamEvent(await checkpointedEvent(checkpoints[1]));

    expect(observed).toEqual([]);
  });

  it('re-observes checkpoints replaced after a prune, even when the pruned tip already covers them', async () => {
    await txSource.handleBlockStreamEvent(await checkpointedEvent(checkpoints[2]));
    observed = [];

    // Checkpoint 3 is reorged out and replaced. By the time the prune is detected, the replacement is
    // already the source's checkpointed tip, so the event's tip covers a checkpoint number whose new
    // content was never observed — only `block` (the last agreed block, in checkpoint 2) is trustworthy.
    checkpoints[2] = await Checkpoint.random(CheckpointNumber(3), { numBlocks: 1, startBlockNumber: 3 });
    await txSource.handleBlockStreamEvent({
      type: 'chain-pruned',
      block: blockId(2),
      checkpointed: { block: blockId(3), checkpoint: { number: CheckpointNumber(3), hash: '0x00' } },
      proven: { block: blockId(0), checkpoint: { number: CheckpointNumber(0), hash: '0x00' } },
    } as any);
    await txSource.handleBlockStreamEvent(await checkpointedEvent(checkpoints[2]));

    // The walk rewinds to the fork's checkpoint (2), so only the replaced checkpoint 3 is re-observed with its
    // new content; checkpoints 1 and 2 survived below the fork and are not re-walked.
    expect(observed.map(o => o.cursor.checkpointNumber)).toEqual([3]);
    expect(observed[0].txs.map(tx => tx.txEffect.txHash)).toEqual(
      checkpoints[2].blocks[0].body.txEffects.map(tx => tx.txHash),
    );
  });

  it('bounds the post-prune re-walk to the reorg depth rather than restarting from genesis', async () => {
    // Extend to a longer chain so a fork well above genesis makes the bound visible.
    checkpoints.push(await Checkpoint.random(CheckpointNumber(4), { numBlocks: 1, startBlockNumber: 4 }));
    checkpoints.push(await Checkpoint.random(CheckpointNumber(5), { numBlocks: 1, startBlockNumber: 5 }));
    await txSource.handleBlockStreamEvent(await checkpointedEvent(checkpoints[4]));
    observed = [];

    // Only checkpoint 5 is reorged out and replaced; the last agreed block is block 4 (checkpoint 4's boundary).
    checkpoints[4] = await Checkpoint.random(CheckpointNumber(5), { numBlocks: 1, startBlockNumber: 5 });
    await txSource.handleBlockStreamEvent({
      type: 'chain-pruned',
      block: blockId(4),
      checkpointed: { block: blockId(5), checkpoint: { number: CheckpointNumber(5), hash: '0x00' } },
      proven: { block: blockId(0), checkpoint: { number: CheckpointNumber(0), hash: '0x00' } },
    } as any);
    await txSource.handleBlockStreamEvent(await checkpointedEvent(checkpoints[4]));

    // Survivors 1-4 are not re-walked; only the replaced checkpoint 5 is. A reset-to-genesis would have
    // re-delivered the entire [1, 2, 3, 4, 5].
    expect(observed.map(o => o.cursor.checkpointNumber)).toEqual([5]);
    expect(observed[0].txs.map(tx => tx.txEffect.txHash)).toEqual(
      checkpoints[4].blocks[0].body.txEffects.map(tx => tx.txHash),
    );
  });

  it('falls back to the proven checkpoint (not genesis) when the fork block cannot be resolved after a prune', async () => {
    await txSource.handleBlockStreamEvent(await checkpointedEvent(checkpoints[2]));
    observed = [];

    // Checkpoint 3 is replaced, but resolving the fork block throws (e.g. a transient node error). `onChainPruned`
    // has already pruned the store, so leaving the walk cursor un-rewound would silently skip the replacement.
    // With checkpoint 1 proven (final), the reorg can't reach below it, so discovery rewinds to the proven tip and
    // re-walks from checkpoint 2 — never re-scanning the proven prefix from genesis.
    checkpoints[2] = await Checkpoint.random(CheckpointNumber(3), { numBlocks: 1, startBlockNumber: 3 });
    (node as any).getBlock = () => Promise.reject(new Error('node unreachable'));
    await txSource.handleBlockStreamEvent({
      type: 'chain-pruned',
      block: blockId(2),
      checkpointed: { block: blockId(3), checkpoint: { number: CheckpointNumber(3), hash: '0x00' } },
      proven: { block: blockId(1), checkpoint: { number: CheckpointNumber(1), hash: '0x00' } },
    } as any);
    await txSource.handleBlockStreamEvent(await checkpointedEvent(checkpoints[2]));

    // Proven checkpoint 1 is not re-walked; the possibly-replaced region [2, 3] is.
    expect(observed.map(o => o.cursor.checkpointNumber)).toEqual([2, 3]);
    expect(observed[1].txs.map(tx => tx.txEffect.txHash)).toEqual(
      checkpoints[2].blocks[0].body.txEffects.map(tx => tx.txHash),
    );
  });

  it('rewinds correctly for a prune arriving before the first checkpoint event after a resume', async () => {
    checkpoints.push(await Checkpoint.random(CheckpointNumber(4), { numBlocks: 1, startBlockNumber: 4 }));
    checkpoints.push(await Checkpoint.random(CheckpointNumber(5), { numBlocks: 1, startBlockNumber: 5 }));

    // A source resuming from block 4 (checkpoint 3 already covered): start() anchors the walk to that point.
    const resumed = new TxSource({
      binding: { rollupVersion: new Fr(1), chainId: new Fr(1), epochDuration: 32 },
      node,
      clock: { subscribe: () => () => Promise.resolve() },
      fromBlock: BlockNumber(4),
    });
    const resumedObserved: { cursor: DiscoveryCursor; txs: ObservedTx[] }[] = [];
    await resumed.start({
      onBlocksAdded: () => {},
      onObservedTxs: (cursor, txs) => {
        resumedObserved.push({ cursor, txs });
      },
      onBlocksProven: () => {},
      onChainPruned: () => {},
    });
    await (resumed as any).blockStream.stop();

    // A deep reorg to block 1 lands before any chain-checkpointed event. The rewind keys off the block cursor,
    // which start() anchored to the resume point — so it must still fire; otherwise checkpoint 2 is skipped.
    await resumed.handleBlockStreamEvent({
      type: 'chain-pruned',
      block: blockId(1),
      checkpointed: { block: blockId(5), checkpoint: { number: CheckpointNumber(5), hash: '0x00' } },
      proven: { block: blockId(0), checkpoint: { number: CheckpointNumber(0), hash: '0x00' } },
    } as any);
    await resumed.handleBlockStreamEvent(await checkpointedEvent(checkpoints[4]));

    // The re-walk covers the whole replaced region [2..5]; checkpoint 2 — just below the resume point — is not
    // skipped, which it would be if `lastProcessedBlock` were left at 0 and the rewind never fired.
    expect(resumedObserved.map(o => o.cursor.checkpointNumber)).toEqual([2, 3, 4, 5]);

    await resumed.stop();
  });

  it('forwards a proven tip below the agreed block after a prune that lowered the proven frontier', async () => {
    const proven: Array<{ fromBlock: number; toBlock: number }> = [];
    const source = new TxSource({
      binding: { rollupVersion: new Fr(1), chainId: new Fr(1), epochDuration: 32 },
      node,
      clock: { subscribe: () => () => Promise.resolve() },
    });
    await source.start({
      onBlocksAdded: () => {},
      onObservedTxs: () => {},
      onBlocksProven: range => {
        proven.push(range);
      },
      onChainPruned: () => {},
    });
    await source.handleBlockStreamEvent({
      type: 'chain-proven',
      block: blockId(40),
      checkpoint: { number: CheckpointNumber(40), hash: '0x00' },
    } as any);
    await source.handleBlockStreamEvent({
      type: 'chain-pruned',
      block: blockId(25),
      checkpointed: { block: blockId(25), checkpoint: { number: CheckpointNumber(25), hash: '0x00' } },
      proven: { block: blockId(10), checkpoint: { number: CheckpointNumber(10), hash: '0x00' } },
    } as any);
    await source.handleBlockStreamEvent({
      type: 'chain-proven',
      block: blockId(15),
      checkpoint: { number: CheckpointNumber(15), hash: '0x00' },
    } as any);
    await source.stop();
    expect(proven.map(range => range.toBlock)).toEqual([40, 15]);
    expect(proven[1].fromBlock).toBe(11);
  });

  it('skips the event when the node no longer serves a promised checkpoint', async () => {
    const event = await checkpointedEvent(checkpoints[2]);
    checkpoints = [];

    await txSource.handleBlockStreamEvent(event);
    expect(observed).toEqual([]);

    // Once the node serves them again, a fresh tip event backfills all of them.
    for (let i = 1; i <= 3; i++) {
      checkpoints.push(await Checkpoint.random(CheckpointNumber(i), { numBlocks: 1, startBlockNumber: i }));
    }
    await txSource.handleBlockStreamEvent(await checkpointedEvent(checkpoints[2]));
    expect(observed.map(o => o.cursor.checkpointNumber)).toEqual([1, 2, 3]);
  });
});
