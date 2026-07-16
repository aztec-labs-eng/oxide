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
    txSource = new TxSource({
      binding: { rollupVersion: new Fr(1), chainId: new Fr(1), epochDuration: 32 },
      node: makeNode(),
      pollingIntervalMS: 1_000_000,
    });
    await txSource.start({
      onBlocksAdded: () => {},
      onObservedTxs: (cursor, txs) => {
        observed.push({ cursor, txs });
      },
      onBlocksProven: () => {},
      onChainPruned: () => {},
    });
    // Halt the polling stream: these tests drive block-stream events directly.
    await (txSource as any).blockStream.stop();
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

    // The prune replaced observed content, so the walk restarts from scratch: checkpoints may be re-delivered
    // (discovery dedupes via its cursor history), but the replaced checkpoint's new content must be among them.
    expect(observed.map(o => o.cursor.checkpointNumber)).toEqual([1, 2, 3]);
    expect(observed[2].txs.map(tx => tx.txEffect.txHash)).toEqual(
      checkpoints[2].blocks[0].body.txEffects.map(tx => tx.txHash),
    );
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
