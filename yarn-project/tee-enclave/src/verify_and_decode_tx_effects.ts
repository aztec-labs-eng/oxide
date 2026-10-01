import { decodeTxBlobData } from '@aztec-labs/blob-lib/encoding';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';
import { type BlockHeader, TxEffect } from '@aztec-labs/stdlib/tx';

import { type Constrained, derive, markConstrained } from '@oxide/oxide-lib/constrained.js';
import { verifyBlockHeaderInArchive, verifyTxEffectsTreeMembership } from '@oxide/oxide-lib/membership.js';
import type { ArchivedTxEffectsHints, TxEffectsAtAnchorHints, TxEffectsHints } from '@oxide/oxide-lib/types.js';

/**
 * Proves that the tx was included in the chain at anchor block or one of its ancestors, and returns its effects
 * decoded from the blob fields the block's tx effects tree commits to.
 */
export async function verifyAndDecodeTxEffectsAtAnchor(
  hints: TxEffectsAtAnchorHints,
  anchorBlockHeader: Constrained<BlockHeader>,
): Promise<Constrained<TxEffect>> {
  const archiveRoot = derive(anchorBlockHeader, h => h.lastArchive.root);

  // 1. Verify that the block in which the tx was included is either the anchor block or is one of the anchor block's
  // ancestors.
  let txBlockHeader: Constrained<BlockHeader>;
  switch (hints.anchorRelation.kind) {
    case 'txBlockIsAnchor': {
      const anchorBlockHash = await anchorBlockHeader.hash();
      const txBlockHash = await hints.txEffectsHints.txBlockHeader.hash();
      if (!anchorBlockHash.equals(txBlockHash)) {
        throw new Error('Tx block claims to be the anchor block but its hash differs from the anchor block hash');
      }
      txBlockHeader = markConstrained(hints.txEffectsHints.txBlockHeader, 'hash equals anchor block hash');
      break;
    }
    case 'txBlockIsAncestorOfAnchor':
      txBlockHeader = await verifyBlockHeaderInArchive(
        hints.txEffectsHints.txBlockHeader,
        hints.anchorRelation.archiveMembershipWitness,
        archiveRoot,
      );
      break;
    default: {
      // Just to be sure we don't accidentally introduce a typo which would result in the check being skipped.
      const unknownRelation: never = hints.anchorRelation;
      throw new Error(`Unknown anchor relation kind: ${JSON.stringify(unknownRelation)}`);
    }
  }

  // 2. Decode the tx's blob fields and prove their leaf is in the block's tx effects tree.
  return verifyTxEffectInBlock(hints.txEffectsHints, txBlockHeader);
}

/**
 * Proves that the tx was included in a block whose hash is a leaf of the given archive root, and returns its effects
 * decoded from the blob fields the block's tx effects tree commits to, along with the constrained block header.
 */
export async function verifyAndDecodeArchivedTxEffects(
  hints: ArchivedTxEffectsHints,
  archiveRoot: Constrained<Fr>,
): Promise<{ txEffect: Constrained<TxEffect>; txBlockHeader: Constrained<BlockHeader> }> {
  const txBlockHeader = await verifyBlockHeaderInArchive(
    hints.txEffectsHints.txBlockHeader,
    hints.archiveMembershipWitness,
    archiveRoot,
  );
  const txEffect = await verifyTxEffectInBlock(hints.txEffectsHints, txBlockHeader);
  return { txEffect, txBlockHeader };
}

/** Decodes the tx's blob fields and proves the leaf recomputed from them is under the block's tx effects tree root. */
export async function verifyTxEffectInBlock(
  hints: TxEffectsHints,
  txBlockHeader: Constrained<BlockHeader>,
): Promise<Constrained<TxEffect>> {
  let txEffect: TxEffect;
  try {
    const txBlobData = decodeTxBlobData(hints.txBlobFields);
    const declared = txBlobData.txStartMarker.numBlobFields;
    if (declared !== hints.txBlobFields.length) {
      throw new Error(`tx start marker declares ${declared} fields, got ${hints.txBlobFields.length}`);
    }
    txEffect = TxEffect.fromTxBlobData(txBlobData);
  } catch (err) {
    throw new Error(`Failed to decode tx blob fields: ${err instanceof Error ? err.message : err}`);
  }

  // Never accept a leaf from the caller: with variable-depth paths an internal node would pass as a leaf.
  const leaf = await txEffect.computeTxEffectsTreeLeaf();
  await verifyTxEffectsTreeMembership(
    leaf,
    hints.leafIndex,
    hints.siblingPath,
    derive(txBlockHeader, h => h.txEffectsTreeRoot),
  );
  return markConstrained(txEffect, 'leaf recomputed from the effects hashes to the authenticated tx effects tree root');
}
