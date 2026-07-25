import { SpongeBlob } from '@aztec/blob-lib';
import { encodeBlockBlobData } from '@aztec/blob-lib/encoding';
import { ARCHIVE_HEIGHT } from '@aztec/constants';
import { BlockNumber } from '@aztec/foundation/branded-types';
import type { MembershipWitness } from '@aztec/foundation/trees';
import { BlockHash, L2Block } from '@aztec/stdlib/block';
import type { AztecNode } from '@aztec/stdlib/interfaces/client';
import type { BlockHeader, TxEffect, TxHash } from '@aztec/stdlib/tx';

import type { ArchivedTxEffectsHints, TxBlockAnchorRelation, TxEffectsAtAnchorHints } from '@oxide/oxide-lib/types.js';

import { type ArchiveRef, blockResponseToL2Block } from './archive_ref.js';
import { PermanentError } from './errors.js';

/**
 * Produces hints that prove a transaction's effects belong to the anchor block or one of its ancestors.
 */
export async function produceTxEffectsAtAnchorHints(
  node: AztecNode,
  txHash: TxHash,
  anchorBlockHash: BlockHash,
): Promise<{ effects: TxEffect; hints: TxEffectsAtAnchorHints }> {
  const indexedTxEffect = await node.getTxEffect(txHash);
  if (!indexedTxEffect) {
    throw new Error(`Tx effect not found for hash ${txHash}`);
  }

  // The body carries the blob data the hints hash over.
  const txBlockResp = await node.getBlock(indexedTxEffect.l2BlockNumber, { includeTransactions: true });
  if (!txBlockResp) {
    throw new Error(`Block ${indexedTxEffect.l2BlockNumber} not found`);
  }
  const txBlock = blockResponseToL2Block(txBlockResp);

  const txBlockHash = await txBlock.hash();
  let anchorRelation: TxBlockAnchorRelation;
  if (txBlockHash.equals(anchorBlockHash)) {
    anchorRelation = { kind: 'txBlockIsAnchor' };
  } else {
    const archiveMembershipWitness = await node.getBlockHashMembershipWitness(anchorBlockHash, txBlockHash);
    if (!archiveMembershipWitness) {
      throw new Error(
        `Tx block ${txBlock.number} is not an ancestor of anchor block (hash ${anchorBlockHash}). ` +
          `The anchor block's lastArchive does not contain the tx block's hash.`,
      );
    }
    anchorRelation = { kind: 'txBlockIsAncestorOfAnchor', archiveMembershipWitness };
  }

  const { previousBlockEndSpongeBlob, previousBlockHeader, previousBlockArchiveMembershipWitness } =
    await computePreviousBlockHints(node, txBlock, anchorBlockHash);

  return {
    effects: indexedTxEffect.data,
    hints: {
      anchorRelation,
      txEffectsHints: {
        txBlockHeader: txBlock.header,
        previousBlockEndSpongeBlob,
        previousBlockHeader,
        previousBlockArchiveMembershipWitness,
        blockBlobFields: encodeBlockBlobData(txBlock.toBlockBlobData()),
        txIndexInBlock: indexedTxEffect.txIndexInBlock,
      },
    },
  };
}

/**
 * Produces hints that prove the effects of the tx with hash `txHash` belong to a block whose hash is in the given
 * `archive`. The witnesses are obtained from the provided Aztec `node`.
 */
export async function produceArchivedTxEffectsHints(
  node: AztecNode,
  txHash: TxHash,
  archive: ArchiveRef,
): Promise<ArchivedTxEffectsHints> {
  const indexedTxEffect = await node.getTxEffect(txHash);
  if (!indexedTxEffect) {
    throw new Error(`Tx effect not found for hash ${txHash}`);
  }

  // The body carries the blob data the hints hash over.
  const txBlockResp = await node.getBlock(indexedTxEffect.l2BlockNumber, { includeTransactions: true });
  if (!txBlockResp) {
    throw new Error(`Block ${indexedTxEffect.l2BlockNumber} not found`);
  }
  const txBlock = blockResponseToL2Block(txBlockResp);

  const txBlockHash = await txBlock.hash();
  const archiveMembershipWitness = await node.getBlockHashMembershipWitness(
    archive.witnessReferenceBlockNumber,
    txBlockHash,
  );
  if (!archiveMembershipWitness) {
    throw new Error(`Tx block ${txBlockHash} is not in the archive ${archive.root}`);
  }

  const { previousBlockEndSpongeBlob, previousBlockHeader, previousBlockArchiveMembershipWitness } =
    await computePreviousBlockHints(node, txBlock, archive.witnessReferenceBlockNumber);

  return {
    archiveMembershipWitness,
    txEffectsHints: {
      txBlockHeader: txBlock.header,
      previousBlockEndSpongeBlob,
      previousBlockHeader,
      previousBlockArchiveMembershipWitness,
      blockBlobFields: encodeBlockBlobData(txBlock.toBlockBlobData()),
      txIndexInBlock: indexedTxEffect.txIndexInBlock,
    },
  };
}

/** The sponge state the target block absorbs into, plus what the checker needs to authenticate that sponge. */
async function computePreviousBlockHints(
  node: AztecNode,
  txBlock: L2Block,
  archiveReferenceBlock: BlockNumber | BlockHash,
): Promise<{
  previousBlockEndSpongeBlob: SpongeBlob;
  previousBlockHeader: BlockHeader;
  previousBlockArchiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
}> {
  if (txBlock.number === 0) {
    throw new PermanentError('Target block is genesis block, which is not supported as a target.');
  }

  // The sponge at the start of the target block: replay it through every prior block in the same checkpoint.
  const sponge = SpongeBlob.init();
  if (txBlock.indexWithinCheckpoint > 0) {
    const firstBlockInCheckpoint = BlockNumber(txBlock.number - txBlock.indexWithinCheckpoint);
    const previousBlocks = await node.getBlocks(firstBlockInCheckpoint, txBlock.indexWithinCheckpoint, {
      includeTransactions: true,
    });
    if (previousBlocks.length !== txBlock.indexWithinCheckpoint) {
      throw new Error(
        `Expected ${txBlock.indexWithinCheckpoint} previous blocks in the checkpoint, got ${previousBlocks.length}`,
      );
    }
    for (const block of previousBlocks) {
      await sponge.absorb(encodeBlockBlobData(blockResponseToL2Block(block).toBlockBlobData()));
    }
  }

  // The predecessor authenticates the sponge, or across a checkpoint boundary proves the target really is first in
  // its checkpoint.
  const prevBlockNumber = BlockNumber(txBlock.number - 1);
  const previousBlockData = await node.getBlockData(prevBlockNumber);
  if (!previousBlockData) {
    throw new Error(`Previous block ${prevBlockNumber} header not found`);
  }
  const previousBlockHeader = previousBlockData.header;
  const previousBlockHash = previousBlockData.blockHash;
  const previousBlockArchiveMembershipWitness = await node.getBlockHashMembershipWitness(
    archiveReferenceBlock,
    previousBlockHash,
  );
  if (!previousBlockArchiveMembershipWitness) {
    throw new Error(`Previous block ${prevBlockNumber} not found in anchor's archive.`);
  }

  return {
    previousBlockEndSpongeBlob: sponge,
    previousBlockHeader,
    previousBlockArchiveMembershipWitness,
  };
}
