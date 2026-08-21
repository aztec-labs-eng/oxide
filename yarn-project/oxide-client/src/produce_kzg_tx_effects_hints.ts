import { computeBlobsHashFromBlobs, getBlobsPerL1Block, getKzg } from '@aztec/blob-lib';
import { encodeBlockBlobData } from '@aztec/blob-lib/encoding';
import type { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import type { BlockHash } from '@aztec/stdlib/block';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';
import type { TxEffect, TxHash } from '@aztec/stdlib/tx';

import { DATA_CELLS_PER_BLOB, numCellsToCoverFields } from '@oxide/oxide-lib/kzg_cells.js';
import type { KzgCheckpointHints, KzgTxEffectsAtAnchorHints, TxBlockAnchorRelation } from '@oxide/oxide-lib/types.js';

import { blockResponseToL2Block } from './archive_ref.js';

/** The node reads the KZG hint production performs. */
export type KzgHintDataSource = Pick<
  AztecNode,
  'getTxEffect' | 'getBlock' | 'getBlocks' | 'getBlockHashMembershipWitness' | 'getCheckpointsData'
>;

/**
 * Produces hints that prove through KZG cell openings that a transaction's effects belong to a block that is the
 * anchor block or one of its ancestors.
 *
 * The heavy KZG work happens here on the client: blob assembly, commitment computation, and EIP-7594 cell proof
 * computation (roughly half a second per blob, cacheable per checkpoint). The enclave only verifies one batched cell
 * proof and parses the verified fields.
 */
export async function produceKzgTxEffectsAtAnchorHints(
  chain: KzgHintDataSource,
  txHash: TxHash,
  anchorBlockHash: BlockHash,
): Promise<{ effects: TxEffect; hints: KzgTxEffectsAtAnchorHints }> {
  // 1. Look up the tx effect
  const indexedTxEffect = await chain.getTxEffect(txHash);
  if (!indexedTxEffect) {
    throw new Error(`Tx effect not found for hash ${txHash}`);
  }

  // 2. Fetch the tx's block
  const txBlockResp = await chain.getBlock(indexedTxEffect.l2BlockNumber, { includeTransactions: true });
  if (!txBlockResp) {
    throw new Error(`Block ${indexedTxEffect.l2BlockNumber} not found`);
  }
  const txBlock = blockResponseToL2Block(txBlockResp);

  // 3. If the tx block is not the anchor block we will get a witness that it's one of the ancestors.
  const txBlockHash = await txBlock.hash();
  let anchorRelation: TxBlockAnchorRelation;
  if (txBlockHash.equals(anchorBlockHash)) {
    anchorRelation = { kind: 'txBlockIsAnchor' };
  } else {
    const archiveMembershipWitness = await chain.getBlockHashMembershipWitness(anchorBlockHash, txBlockHash);
    if (!archiveMembershipWitness) {
      throw new Error(
        `Tx block ${txBlock.number} is not an ancestor of anchor block (hash ${anchorBlockHash}). ` +
          `The anchor block's lastArchive does not contain the tx block's hash.`,
      );
    }
    anchorRelation = { kind: 'txBlockIsAncestorOfAnchor', archiveMembershipWitness };
  }

  // 4. Build the checkpoint's blobs and the cell proofs covering the stream prefix that ends with the tx block.
  const checkpoint = await produceKzgCheckpointHints(chain, txBlock.checkpointNumber, txBlock.number);

  return {
    effects: indexedTxEffect.data,
    hints: {
      anchorRelation,
      txEffectsHints: {
        txBlockHeader: txBlock.header,
        checkpoint,
        txIndexInBlock: indexedTxEffect.txIndexInBlock,
      },
    },
  };
}

/**
 * Builds the KZG material for one checkpoint: re-encodes the checkpoint's blob field stream from its blocks, computes
 * the blob commitments, and computes cell proofs for the prefix cells that cover the stream up to and including the
 * target block.
 */
async function produceKzgCheckpointHints(
  chain: KzgHintDataSource,
  checkpointNumber: CheckpointNumber,
  targetBlockNumber: BlockNumber,
): Promise<KzgCheckpointHints> {
  const [checkpointData] = await chain.getCheckpointsData({ from: checkpointNumber, limit: 1 });
  if (!checkpointData || checkpointData.checkpointNumber !== checkpointNumber) {
    throw new Error(`Checkpoint ${checkpointNumber} not found`);
  }

  const blockResponses = await chain.getBlocks(checkpointData.startBlock, checkpointData.blockCount, {
    includeTransactions: true,
  });
  if (blockResponses.length !== checkpointData.blockCount) {
    throw new Error(
      `Expected ${checkpointData.blockCount} blocks in checkpoint ${checkpointNumber}, got ${blockResponses.length}`,
    );
  }
  const blocks = blockResponses.map(blockResponseToL2Block);

  // Re-encode the checkpoint's full blob field stream from the block bodies, exactly as the sequencer did.
  const perBlockFields = blocks.map(block => encodeBlockBlobData(block.toBlockBlobData()));
  const targetBlockIndex = targetBlockNumber - checkpointData.startBlock;
  if (targetBlockIndex < 0 || targetBlockIndex >= blocks.length) {
    throw new Error(`Block ${targetBlockNumber} is not in checkpoint ${checkpointNumber}`);
  }
  const allFields = perBlockFields.flat();

  // Build the blobs and cross-check the re-encoded stream against the checkpoint header before doing any KZG work.
  const blobs = await getBlobsPerL1Block(allFields);
  const computedBlobsHash = computeBlobsHashFromBlobs(blobs);
  if (!computedBlobsHash.equals(checkpointData.header.blobsHash)) {
    throw new Error(
      `Re-encoded checkpoint ${checkpointNumber} does not match its header's blobsHash: ` +
        `computed ${computedBlobsHash}, expected ${checkpointData.header.blobsHash}`,
    );
  }

  // Compute cell proofs for the blobs that carry the prefix ending with the target block.
  const prefixFieldCount = perBlockFields
    .slice(0, targetBlockIndex + 1)
    .reduce((total, fields) => total + fields.length, 0);
  const numPrefixCells = numCellsToCoverFields(prefixFieldCount);
  const numPrefixBlobs = Math.ceil(numPrefixCells / DATA_CELLS_PER_BLOB);

  const cells: Buffer[] = [];
  const cellProofs: Buffer[] = [];
  for (let blobIndex = 0; blobIndex < numPrefixBlobs; blobIndex++) {
    const cellsAndProofs = await getKzg().asyncComputeCellsAndKzgProofs(blobs[blobIndex].data);
    const cellsFromBlob = Math.min(DATA_CELLS_PER_BLOB, numPrefixCells - blobIndex * DATA_CELLS_PER_BLOB);
    for (let cellIndex = 0; cellIndex < cellsFromBlob; cellIndex++) {
      cells.push(Buffer.from(cellsAndProofs.cells[cellIndex]));
      cellProofs.push(Buffer.from(cellsAndProofs.proofs[cellIndex]));
    }
  }

  return {
    checkpointHeader: checkpointData.header,
    blobCommitments: blobs.map(blob => blob.commitment),
    cells,
    cellProofs,
  };
}
