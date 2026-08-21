import { computeBlobsHash, computeEthVersionedBlobHash, getKzg } from '@aztec/blob-lib';
import { type BlockBlobData, decodeBlockBlobData, isCheckpointEndMarker } from '@aztec/blob-lib/encoding';
import { Fr } from '@aztec/foundation/curves/bn254';
import { FieldReader } from '@aztec/foundation/serialize';
import type { CheckpointHeader } from '@aztec/stdlib/rollup';
import { type BlockHeader, TxEffect } from '@aztec/stdlib/tx';

import { type Constrained, derive, markConstrained } from '@oxide/oxide-lib/constrained.js';
import { DATA_CELLS_PER_BLOB, cellsToFields, prefixCellPosition } from '@oxide/oxide-lib/kzg_cells.js';
import type { KzgCheckpointHints, KzgTxEffectsAtAnchorHints, KzgTxEffectsHints } from '@oxide/oxide-lib/types.js';

import { verifyTxBlockAnchorRelation } from './verify_and_decode_tx_effects.js';

/**
 * Authenticates a client-supplied checkpoint header, i.e. proves that the header belongs to a checkpoint of the real
 * chain. This is the trust boundary of the KZG path and it is deliberately injected: the planned production
 * implementation verifies a checkpoint or epoch root rollup proof whose public inputs contain the checkpoint header
 * hash (see engineering-design-docs/kzg-blob-openings.md). Until that lands, the KZG path must not be wired into any
 * signing flow with an authenticator that merely declares the header trusted.
 */
export type CheckpointHeaderAuthenticator = (header: CheckpointHeader) => Promise<Constrained<CheckpointHeader>>;

/**
 * Proves through KZG cell openings that the tx was included in the chain at the anchor block or one of its ancestors,
 * and returns its effects decoded from the checkpoint's DA-committed blob cells.
 *
 * Compared to `verifyAndDecodeTxEffectsAtAnchor` this path does not replay the Poseidon2 blob sponge. It instead
 * authenticates a prefix of the checkpoint's blob field stream against the checkpoint's KZG blob commitments (one
 * batched pairing check) and localizes the tx block by parsing that prefix from field zero.
 */
export async function verifyAndDecodeTxEffectsAtAnchorViaKzg(
  hints: KzgTxEffectsAtAnchorHints,
  anchorBlockHeader: Constrained<BlockHeader>,
  authenticateCheckpointHeader: CheckpointHeaderAuthenticator,
): Promise<Constrained<TxEffect>> {
  // 1. Verify that the block in which the tx was included is either the anchor block or one of its ancestors.
  const txBlockHeader = await verifyTxBlockAnchorRelation(
    hints.anchorRelation,
    hints.txEffectsHints.txBlockHeader,
    anchorBlockHeader,
  );

  // 2. Authenticate the blob cells against the checkpoint's commitments and decode the tx effect from them.
  return verifyCellsAndDecodeTxEffect(hints.txEffectsHints, txBlockHeader, authenticateCheckpointHeader);
}

/** Authenticates the checkpoint's blob cells, localizes the tx block in them, and decodes the target tx effect. */
async function verifyCellsAndDecodeTxEffect(
  hints: KzgTxEffectsHints,
  txBlockHeader: Constrained<BlockHeader>,
  authenticateCheckpointHeader: CheckpointHeaderAuthenticator,
): Promise<Constrained<TxEffect>> {
  const checkpointHeader = await authenticateCheckpointHeader(hints.checkpoint.checkpointHeader);
  const blobCommitments = verifyBlobCommitmentsAgainstBlobsHash(hints.checkpoint, checkpointHeader);
  const prefixFields = await verifyPrefixCells(hints.checkpoint, blobCommitments);
  const blockBlobData = decodeTxBlockFromCheckpointPrefix(prefixFields, txBlockHeader);

  if (hints.txIndexInBlock < 0 || hints.txIndexInBlock >= blockBlobData.txs.length) {
    throw new Error(`txIndexInBlock ${hints.txIndexInBlock} is out of range [0, ${blockBlobData.txs.length})`);
  }
  return derive(blockBlobData, d => TxEffect.fromTxBlobData(d.txs[hints.txIndexInBlock]));
}

/**
 * Verifies that the supplied blob commitments are exactly the checkpoint's blobs: their EIP-4844 versioned hashes
 * must hash to the constrained checkpoint header's `blobsHash`.
 */
export function verifyBlobCommitmentsAgainstBlobsHash(
  hints: Pick<KzgCheckpointHints, 'blobCommitments'>,
  checkpointHeader: Constrained<CheckpointHeader>,
): Constrained<Buffer[]> {
  if (hints.blobCommitments.length === 0) {
    throw new Error('No blob commitments supplied');
  }
  const versionedHashes = hints.blobCommitments.map(commitment => computeEthVersionedBlobHash(commitment));
  const computedBlobsHash = computeBlobsHash(versionedHashes);
  if (!computedBlobsHash.equals(checkpointHeader.blobsHash)) {
    throw new Error(
      `Blob commitments do not hash to the checkpoint's blobsHash: computed ${computedBlobsHash}, ` +
        `expected ${checkpointHeader.blobsHash}`,
    );
  }
  return markConstrained(hints.blobCommitments, 'versioned hashes equal constrained checkpoint blobsHash');
}

/**
 * Verifies the supplied cells as the contiguous prefix of the checkpoint's blob field stream with one batched KZG
 * cell proof verification against the constrained blob commitments, and returns the prefix decoded as field elements.
 *
 * The prefix is anchored at cell zero of blob zero by construction: cell `i` of the supplied array is checked against
 * commitment `floor(i / 64)` at in-blob cell index `i % 64`, so the client cannot shift, reorder, or omit cells.
 */
export async function verifyPrefixCells(
  hints: Pick<KzgCheckpointHints, 'cells' | 'cellProofs'>,
  blobCommitments: Constrained<Buffer[]>,
): Promise<Constrained<Fr[]>> {
  const { cells, cellProofs } = hints;
  if (cells.length === 0) {
    throw new Error('No cells supplied');
  }
  if (cells.length !== cellProofs.length) {
    throw new Error(`Got ${cells.length} cells but ${cellProofs.length} cell proofs`);
  }
  if (cells.length > blobCommitments.length * DATA_CELLS_PER_BLOB) {
    throw new Error(
      `Got ${cells.length} cells, exceeds the ${blobCommitments.length * DATA_CELLS_PER_BLOB} data cells of ` +
        `${blobCommitments.length} blobs`,
    );
  }

  const commitmentPerCell: Uint8Array[] = [];
  const cellIndices: number[] = [];
  for (let i = 0; i < cells.length; i++) {
    const { blobIndex, cellIndex } = prefixCellPosition(i);
    commitmentPerCell.push(blobCommitments[blobIndex]);
    cellIndices.push(cellIndex);
  }

  const valid = await getKzg().asyncVerifyCellKzgProofBatch(commitmentPerCell, cellIndices, cells, cellProofs);
  if (!valid) {
    throw new Error('KZG cell proof batch verification failed');
  }
  return markConstrained(cellsToFields(cells), 'cells verify against constrained blob commitments');
}

/**
 * Parses the checkpoint's blob field stream from field zero and returns the tx block's blob data.
 *
 * Parsing must start at field zero: the stream is only self-delimiting when walked from its fixed origin. A parse
 * started at a client-chosen offset could be fooled by marker-shaped values embedded in user-controlled log fields.
 * Walking from the origin, such values are consumed as log contents and are never interpreted as markers.
 *
 * The target block is identified by its block number and then cross-checked field by field against the constrained
 * block header: the block-end blob data duplicates the header's timestamp, last archive root, end state roots,
 * next-available leaf indices, and total mana. A match proves the parsed range is exactly the target block's tx
 * effects, because the header is archive-constrained and its end state commits to the full chain state.
 */
export function decodeTxBlockFromCheckpointPrefix(
  prefixFields: Constrained<Fr[]>,
  txBlockHeader: Constrained<BlockHeader>,
): Constrained<BlockBlobData> {
  const targetBlockNumber = txBlockHeader.getBlockNumber();
  const reader = new FieldReader(prefixFields);
  for (let blockIndex = 0; ; blockIndex++) {
    if (reader.isFinished()) {
      throw new Error(`Ran out of verified cells before reaching block ${targetBlockNumber}; supply a longer prefix`);
    }
    if (isCheckpointEndMarker(reader.peekField())) {
      throw new Error(`Reached the checkpoint end marker before finding block ${targetBlockNumber}`);
    }

    const isFirstBlockInCheckpoint = blockIndex === 0;
    let blockBlobData: BlockBlobData;
    try {
      blockBlobData = decodeBlockBlobData(reader, isFirstBlockInCheckpoint);
    } catch (err) {
      throw new Error(`Failed to decode verified blob fields: ${err instanceof Error ? err.message : err}`);
    }
    if (blockBlobData.blockEndMarker.blockNumber !== targetBlockNumber) {
      // A preceding block of the checkpoint; its fields were consumed by the deterministic parse, walk on.
      continue;
    }

    assertBlockEndDataMatchesHeader(blockBlobData, txBlockHeader, isFirstBlockInCheckpoint);
    return markConstrained(blockBlobData, 'parsed from stream origin, block end data equals constrained header');
  }
}

/** Asserts that a parsed block's end blob data equals the corresponding fields of the constrained block header. */
function assertBlockEndDataMatchesHeader(
  block: BlockBlobData,
  header: Constrained<BlockHeader>,
  isFirstBlockInCheckpoint: boolean,
): void {
  const mismatch = (what: string, got: unknown, expected: unknown): Error =>
    new Error(`Block end data does not match the tx block header: ${what} is ${got}, header has ${expected}`);

  if (block.blockEndMarker.timestamp !== header.globalVariables.timestamp) {
    throw mismatch('timestamp', block.blockEndMarker.timestamp, header.globalVariables.timestamp);
  }
  if (!block.lastArchiveRoot.equals(header.lastArchive.root)) {
    throw mismatch('lastArchiveRoot', block.lastArchiveRoot, header.lastArchive.root);
  }
  const partial = header.state.partial;
  if (!block.noteHashRoot.equals(partial.noteHashTree.root)) {
    throw mismatch('noteHashRoot', block.noteHashRoot, partial.noteHashTree.root);
  }
  if (!block.nullifierRoot.equals(partial.nullifierTree.root)) {
    throw mismatch('nullifierRoot', block.nullifierRoot, partial.nullifierTree.root);
  }
  if (!block.publicDataRoot.equals(partial.publicDataTree.root)) {
    throw mismatch('publicDataRoot', block.publicDataRoot, partial.publicDataTree.root);
  }
  const state = block.blockEndStateField;
  if (state.noteHashNextAvailableLeafIndex !== partial.noteHashTree.nextAvailableLeafIndex) {
    throw mismatch(
      'noteHashNextAvailableLeafIndex',
      state.noteHashNextAvailableLeafIndex,
      partial.noteHashTree.nextAvailableLeafIndex,
    );
  }
  if (state.nullifierNextAvailableLeafIndex !== partial.nullifierTree.nextAvailableLeafIndex) {
    throw mismatch(
      'nullifierNextAvailableLeafIndex',
      state.nullifierNextAvailableLeafIndex,
      partial.nullifierTree.nextAvailableLeafIndex,
    );
  }
  if (state.publicDataNextAvailableLeafIndex !== partial.publicDataTree.nextAvailableLeafIndex) {
    throw mismatch(
      'publicDataNextAvailableLeafIndex',
      state.publicDataNextAvailableLeafIndex,
      partial.publicDataTree.nextAvailableLeafIndex,
    );
  }
  if (state.l1ToL2MessageNextAvailableLeafIndex !== header.state.l1ToL2MessageTree.nextAvailableLeafIndex) {
    throw mismatch(
      'l1ToL2MessageNextAvailableLeafIndex',
      state.l1ToL2MessageNextAvailableLeafIndex,
      header.state.l1ToL2MessageTree.nextAvailableLeafIndex,
    );
  }
  if (!new Fr(state.totalManaUsed).equals(header.totalManaUsed)) {
    throw mismatch('totalManaUsed', state.totalManaUsed, header.totalManaUsed);
  }
  if (isFirstBlockInCheckpoint) {
    if (!block.l1ToL2MessageRoot || !block.l1ToL2MessageRoot.equals(header.state.l1ToL2MessageTree.root)) {
      throw mismatch('l1ToL2MessageRoot', block.l1ToL2MessageRoot, header.state.l1ToL2MessageTree.root);
    }
  }
}
