import { computeBlobsHashFromBlobs, getBlobsPerL1Block, getKzg } from '@aztec/blob-lib';
import {
  type BlockBlobData,
  type CheckpointBlobData,
  encodeBlockBlobData,
  encodeCheckpointBlobData,
  makeBlockEndBlobData,
  makeCheckpointBlobData,
  makeTxBlobData,
} from '@aztec/blob-lib/encoding';
import { Fr } from '@aztec/foundation/curves/bn254';
import { CheckpointHeader } from '@aztec/stdlib/rollup';
import { AppendOnlyTreeSnapshot } from '@aztec/stdlib/trees';
import { BlockHeader, GlobalVariables, PartialStateReference, StateReference } from '@aztec/stdlib/tx';

import { type Constrained, testConstrained } from '@oxide/oxide-lib/constrained.js';
import { DATA_CELLS_PER_BLOB, numCellsToCoverFields } from '@oxide/oxide-lib/kzg_cells.js';
import type { KzgCheckpointHints, KzgTxEffectsAtAnchorHints } from '@oxide/oxide-lib/types.js';

import { beforeAll, describe, expect, it } from '@jest/globals';

import {
  type CheckpointHeaderAuthenticator,
  verifyAndDecodeTxEffectsAtAnchorViaKzg,
} from './verify_and_decode_tx_effects_kzg.js';

const trustCheckpointHeader: CheckpointHeaderAuthenticator = header => Promise.resolve(testConstrained(header));

/** Builds a block header whose fields agree with the block's end blob data, as the rollup circuits enforce on chain. */
function headerForBlock(block: BlockBlobData, firstBlockL1ToL2MessageRoot: Fr): BlockHeader {
  const state = block.blockEndStateField;
  return BlockHeader.empty({
    lastArchive: new AppendOnlyTreeSnapshot(block.lastArchiveRoot, 0),
    state: new StateReference(
      new AppendOnlyTreeSnapshot(
        block.l1ToL2MessageRoot ?? firstBlockL1ToL2MessageRoot,
        state.l1ToL2MessageNextAvailableLeafIndex,
      ),
      new PartialStateReference(
        new AppendOnlyTreeSnapshot(block.noteHashRoot, state.noteHashNextAvailableLeafIndex),
        new AppendOnlyTreeSnapshot(block.nullifierRoot, state.nullifierNextAvailableLeafIndex),
        new AppendOnlyTreeSnapshot(block.publicDataRoot, state.publicDataNextAvailableLeafIndex),
      ),
    ),
    globalVariables: GlobalVariables.empty({
      blockNumber: block.blockEndMarker.blockNumber,
      timestamp: block.blockEndMarker.timestamp,
    }),
    totalManaUsed: new Fr(state.totalManaUsed),
  });
}

describe('verifyAndDecodeTxEffectsAtAnchorViaKzg', () => {
  // Enough txs that the checkpoint stream spans several cells, so prefix and proof-position checks are exercised.
  const NUM_BLOCKS = 2;
  const NUM_TXS_PER_BLOCK = 12;

  let checkpointBlobData: CheckpointBlobData;
  let checkpointFields: Fr[];
  let blockHeaders: BlockHeader[];
  let checkpointHints: KzgCheckpointHints;

  beforeAll(async () => {
    // Build the blocks by hand: log payloads must be empty for the txs to round-trip through
    // `TxEffect.fromTxBlobData`, and block index 0 must be the first block in the checkpoint.
    const makeDecodableTx = (seed: number) =>
      makeTxBlobData({
        seed,
        txStartMarker: { numPrivateLogs: 0, privateLogsLength: 0, publicLogsLength: 0, contractClassLogLength: 0 },
      });
    const blocks: BlockBlobData[] = Array.from({ length: NUM_BLOCKS }, (_, blockIndex) => ({
      txs: Array.from({ length: NUM_TXS_PER_BLOCK }, (_, txIndex) =>
        makeDecodableTx(1 + blockIndex * 0x1000 + txIndex * 0x100),
      ),
      ...makeBlockEndBlobData({
        isFirstBlock: blockIndex === 0,
        seed: 1 + blockIndex * 0x1000,
        blockEndMarker: { numTxs: NUM_TXS_PER_BLOCK },
      }),
    }));
    checkpointBlobData = makeCheckpointBlobData({ blocks });
    checkpointFields = encodeCheckpointBlobData(checkpointBlobData);
    const firstBlockL1ToL2MessageRoot = checkpointBlobData.blocks[0].l1ToL2MessageRoot!;
    blockHeaders = checkpointBlobData.blocks.map(block => headerForBlock(block, firstBlockL1ToL2MessageRoot));

    const blobs = await getBlobsPerL1Block(checkpointFields);
    const checkpointHeader = CheckpointHeader.empty({ blobsHash: computeBlobsHashFromBlobs(blobs) });

    const numCells = numCellsToCoverFields(checkpointFields.length);
    const cells: Buffer[] = [];
    const cellProofs: Buffer[] = [];
    for (let blobIndex = 0; blobIndex * DATA_CELLS_PER_BLOB < numCells; blobIndex++) {
      const cellsAndProofs = await getKzg().asyncComputeCellsAndKzgProofs(blobs[blobIndex].data);
      const cellsFromBlob = Math.min(DATA_CELLS_PER_BLOB, numCells - blobIndex * DATA_CELLS_PER_BLOB);
      for (let cellIndex = 0; cellIndex < cellsFromBlob; cellIndex++) {
        cells.push(Buffer.from(cellsAndProofs.cells[cellIndex]));
        cellProofs.push(Buffer.from(cellsAndProofs.proofs[cellIndex]));
      }
    }

    checkpointHints = { checkpointHeader, blobCommitments: blobs.map(blob => blob.commitment), cells, cellProofs };
  }, 60_000);

  function hintsForBlock(
    blockIndex: number,
    txIndexInBlock: number,
    overrides: Partial<KzgCheckpointHints> = {},
  ): { hints: KzgTxEffectsAtAnchorHints; anchor: Constrained<BlockHeader> } {
    const txBlockHeader = blockHeaders[blockIndex];
    return {
      hints: {
        anchorRelation: { kind: 'txBlockIsAnchor' },
        txEffectsHints: { txBlockHeader, checkpoint: { ...checkpointHints, ...overrides }, txIndexInBlock },
      },
      anchor: testConstrained(txBlockHeader),
    };
  }

  it('decodes a tx effect from the first block in the checkpoint', async () => {
    const { hints, anchor } = hintsForBlock(0, 1);
    const txEffect = await verifyAndDecodeTxEffectsAtAnchorViaKzg(hints, anchor, trustCheckpointHeader);
    expect(txEffect.txHash.toBigInt()).toEqual(checkpointBlobData.blocks[0].txs[1].txHash.toBigInt());
  });

  it('decodes a tx effect from a later block, walking the preceding blocks', async () => {
    const { hints, anchor } = hintsForBlock(1, 0);
    const txEffect = await verifyAndDecodeTxEffectsAtAnchorViaKzg(hints, anchor, trustCheckpointHeader);
    expect(txEffect.txHash.toBigInt()).toEqual(checkpointBlobData.blocks[1].txs[0].txHash.toBigInt());
  });

  it('rejects a tampered cell', async () => {
    const cells = checkpointHints.cells.map(cell => Buffer.from(cell));
    cells[0][100] ^= 0x01;
    const { hints, anchor } = hintsForBlock(0, 0, { cells });
    await expect(verifyAndDecodeTxEffectsAtAnchorViaKzg(hints, anchor, trustCheckpointHeader)).rejects.toThrow(
      /cell proof batch verification failed|not a canonical|greater or equal to field modulus/,
    );
  });

  it('rejects a cell proof that belongs to a different cell', async () => {
    const cellProofs = [...checkpointHints.cellProofs];
    [cellProofs[0], cellProofs[1]] = [cellProofs[1], cellProofs[0]];
    const { hints, anchor } = hintsForBlock(0, 0, { cellProofs });
    await expect(verifyAndDecodeTxEffectsAtAnchorViaKzg(hints, anchor, trustCheckpointHeader)).rejects.toThrow(
      'KZG cell proof batch verification failed',
    );
  });

  it('rejects blob commitments that do not hash to the checkpoint blobsHash', async () => {
    const otherBlob = (await getBlobsPerL1Block([Fr.random(), Fr.random()]))[0];
    const blobCommitments = [otherBlob.commitment, ...checkpointHints.blobCommitments.slice(1)];
    const { hints, anchor } = hintsForBlock(0, 0, { blobCommitments });
    await expect(verifyAndDecodeTxEffectsAtAnchorViaKzg(hints, anchor, trustCheckpointHeader)).rejects.toThrow(
      "Blob commitments do not hash to the checkpoint's blobsHash",
    );
  });

  it('rejects a block header that does not match the block end data', async () => {
    const { hints, anchor } = hintsForBlock(0, 0);
    const original = blockHeaders[0];
    const tamperedHeader = BlockHeader.empty({
      lastArchive: original.lastArchive,
      state: new StateReference(
        original.state.l1ToL2MessageTree,
        new PartialStateReference(
          new AppendOnlyTreeSnapshot(Fr.random(), original.state.partial.noteHashTree.nextAvailableLeafIndex),
          original.state.partial.nullifierTree,
          original.state.partial.publicDataTree,
        ),
      ),
      globalVariables: original.globalVariables,
      totalManaUsed: original.totalManaUsed,
    });
    hints.txEffectsHints.txBlockHeader = tamperedHeader;
    await expect(
      verifyAndDecodeTxEffectsAtAnchorViaKzg(hints, testConstrained(tamperedHeader), trustCheckpointHeader),
    ).rejects.toThrow('Block end data does not match the tx block header: noteHashRoot');
    void anchor;
  });

  it('rejects an out-of-range txIndexInBlock', async () => {
    const { hints, anchor } = hintsForBlock(0, NUM_TXS_PER_BLOCK);
    await expect(verifyAndDecodeTxEffectsAtAnchorViaKzg(hints, anchor, trustCheckpointHeader)).rejects.toThrow(
      'txIndexInBlock',
    );
  });

  it('rejects a cell prefix that ends before the target block', async () => {
    const firstBlockFields = encodeBlockBlobData(checkpointBlobData.blocks[0]).length;
    const shortCellCount = Math.max(1, numCellsToCoverFields(firstBlockFields) - 1);
    const { hints, anchor } = hintsForBlock(1, 0, {
      cells: checkpointHints.cells.slice(0, shortCellCount),
      cellProofs: checkpointHints.cellProofs.slice(0, shortCellCount),
    });
    await expect(verifyAndDecodeTxEffectsAtAnchorViaKzg(hints, anchor, trustCheckpointHeader)).rejects.toThrow(
      /Ran out of verified cells|Failed to decode verified blob fields/,
    );
  });

  it('rejects mismatched cells and cell proofs lengths', async () => {
    const { hints, anchor } = hintsForBlock(0, 0, { cellProofs: checkpointHints.cellProofs.slice(0, -1) });
    await expect(verifyAndDecodeTxEffectsAtAnchorViaKzg(hints, anchor, trustCheckpointHeader)).rejects.toThrow(
      'cell proofs',
    );
  });

  it('rejects a target block that is not in the checkpoint', async () => {
    const foreignBlockData = makeCheckpointBlobData({ numBlocks: 1, numTxsPerBlock: 1, seed: 999 }).blocks[0];
    const foreignHeader = headerForBlock(foreignBlockData, foreignBlockData.l1ToL2MessageRoot!);
    const { hints } = hintsForBlock(0, 0);
    hints.txEffectsHints.txBlockHeader = foreignHeader;
    await expect(
      verifyAndDecodeTxEffectsAtAnchorViaKzg(hints, testConstrained(foreignHeader), trustCheckpointHeader),
    ).rejects.toThrow(/Reached the checkpoint end marker|Block end data does not match/);
  });
});
