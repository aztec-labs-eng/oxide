import { SpongeBlob } from '@aztec/blob-lib';
import { type BlockBlobData, decodeBlockBlobData } from '@aztec/blob-lib/encoding';
import { Fr } from '@aztec/foundation/curves/bn254';
import { FieldReader } from '@aztec/foundation/serialize';
import { type BlockHeader, TxEffect } from '@aztec/stdlib/tx';

import { verifyArchiveMembership } from '@oxide/oxide-lib/membership.js';
import type { ArchivedTxEffectsHints, TxEffectsAtAnchorHints, TxEffectsHints } from '@oxide/oxide-lib/types.js';

/**
 * Proves that the tx at txIndexInBlock was included in the anchor block or one of its ancestors, and returns its
 * effects decoded from the block's DA-committed blob fields — so the result is exactly what the chain committed as
 * of the anchor block's state. Throws if any verification step fails.
 *
 * The verification chain:
 * 1. anchorBlockHeader hashes to anchorBlockHash
 * 2. txBlockHeader's hash is in the archive tree (rooted at anchorBlockHeader.lastArchive.root)
 * 3. previousBlockHeader is authenticated (archive membership against the same anchor) and is the immediate
 *    predecessor of the target (blockNumber + 1 == target). Then "is first in checkpoint" is derived by comparing
 *    slotNumbers — same slot ⇒ same checkpoint (squeeze the sponge clone and check against prev.spongeBlobHash);
 *    different slot ⇒ different checkpoint (require prevSponge == SpongeBlob.init()).
 * 4. Absorbing the supplied blob fields into the authenticated previousBlockEndSpongeBlob and squeezing yields
 *    txBlockHeader.spongeBlobHash.
 * 5. The tx effects are decoded from that verified stream, which must be fully consumed by the decode.
 */
export async function verifyAndDecodeTxEffectsAtAnchor(
  hints: TxEffectsAtAnchorHints,
  anchorBlockHeader: BlockHeader,
): Promise<TxEffect> {
  const anchorBlockHash = await anchorBlockHeader.hash();
  const archiveRoot = anchorBlockHeader.lastArchive.root;

  // 1. Verify that the block in which the tx was included is either the anchor block or is one of the anchor block's
  // ancestors.
  const txBlockHash = await hints.txEffectsHints.txBlockHeader.hash();
  switch (hints.anchorRelation.kind) {
    case 'txBlockIsAnchor':
      if (!anchorBlockHash.equals(txBlockHash)) {
        throw new Error('Tx block claims to be the anchor block but its hash differs from the anchor block hash');
      }
      break;
    case 'txBlockIsAncestorOfAnchor':
      await verifyArchiveMembership({
        blockHash: txBlockHash,
        witness: hints.anchorRelation.archiveMembershipWitness,
        expectedRoot: archiveRoot,
        label: 'tx block',
      });
      break;
  }

  // 2. Authenticate the blob field stream against the block's sponge blob hash and decode the tx effect from it
  return authenticateBlobFieldsAndDecodeTxEffect(hints.txEffectsHints, archiveRoot);
}

/**
 * Proves that the tx was included in a block whose hash is a leaf of the given archive root, and returns its effects
 * decoded from the block's DA-committed blob fields.
 */
export async function verifyAndDecodeArchivedTxEffects(
  hints: ArchivedTxEffectsHints,
  archiveRoot: Fr,
): Promise<TxEffect> {
  const txBlockHash = await hints.txEffectsHints.txBlockHeader.hash();
  await verifyArchiveMembership({
    blockHash: txBlockHash,
    witness: hints.archiveMembershipWitness,
    expectedRoot: archiveRoot,
    label: 'tx block',
  });
  return authenticateBlobFieldsAndDecodeTxEffect(hints.txEffectsHints, archiveRoot);
}

/**
 * Authenticates the block's blob field stream (previous-block-end sponge anchored via archive membership, then
 * absorbed fields must squeeze to txBlockHeader.spongeBlobHash) and decodes the tx effect at txIndexInBlock from it.
 * The caller must have already authenticated txBlockHeader against the same archive root.
 */
async function authenticateBlobFieldsAndDecodeTxEffect(hints: TxEffectsHints, archiveRoot: Fr): Promise<TxEffect> {
  const isFirstBlockInCheckpoint = await verifyPreviousBlockEndSponge(hints, archiveRoot);

  const blockBlobData = await verifyAndDecodeBlockBlobFields(
    hints.previousBlockEndSpongeBlob,
    hints.blockBlobFields,
    isFirstBlockInCheckpoint,
    hints.txBlockHeader.spongeBlobHash,
  );

  if (hints.txIndexInBlock < 0 || hints.txIndexInBlock >= blockBlobData.txs.length) {
    throw new Error(`txIndexInBlock ${hints.txIndexInBlock} is out of range [0, ${blockBlobData.txs.length})`);
  }
  return TxEffect.fromTxBlobData(blockBlobData.txs[hints.txIndexInBlock]);
}

/** Authenticates a raw block blob field stream against the block's published sponge blob hash, then decodes it. */
export async function verifyAndDecodeBlockBlobFields(
  previousBlockEndSpongeBlob: SpongeBlob,
  blockBlobFields: Fr[],
  isFirstBlockInCheckpoint: boolean,
  expectedSpongeBlobHash: Fr,
): Promise<BlockBlobData> {
  const sponge = previousBlockEndSpongeBlob.clone();
  await sponge.absorb(blockBlobFields);
  const computedSpongeBlobHash = await sponge.squeeze();
  if (!computedSpongeBlobHash.equals(expectedSpongeBlobHash)) {
    throw new Error(
      `Sponge blob hash mismatch: computed ${computedSpongeBlobHash}, expected ${expectedSpongeBlobHash}`,
    );
  }

  const reader = new FieldReader(blockBlobFields);
  let blockBlobData: BlockBlobData;
  try {
    blockBlobData = decodeBlockBlobData(reader, isFirstBlockInCheckpoint);
  } catch (err) {
    throw new Error(`Failed to decode verified block blob fields: ${err instanceof Error ? err.message : err}`);
  }
  if (!reader.isFinished()) {
    throw new Error(`Block blob fields carry ${reader.remainingFields()} trailing fields past the block end data`);
  }
  return blockBlobData;
}

/**
 * Authenticates the previous-block-end sponge state and returns whether the target is first in its checkpoint
 * (derived from slot comparison, to avoid trusting an attacker-provided flag).
 */
async function verifyPreviousBlockEndSponge(hints: TxEffectsHints, archiveRoot: Fr): Promise<boolean> {
  // Authenticate the previous block header via archive membership against the same anchor.
  const previousBlockHash = await hints.previousBlockHeader.hash();
  await verifyArchiveMembership({
    blockHash: previousBlockHash,
    witness: hints.previousBlockArchiveMembershipWitness,
    expectedRoot: archiveRoot,
    label: 'previous block',
  });

  // Previous block must be the immediate predecessor by block number.
  const prevBlockNumber = hints.previousBlockHeader.getBlockNumber();
  const txBlockNumber = hints.txBlockHeader.getBlockNumber();
  if (prevBlockNumber + 1 !== txBlockNumber) {
    throw new Error(
      `Previous block is not the immediate predecessor: prev blockNumber ${prevBlockNumber} + 1 !== target blockNumber ${txBlockNumber}`,
    );
  }

  // Derive is-first-in-checkpoint from slot comparison (each checkpoint has a unique slot).
  const prevSlot = hints.previousBlockHeader.globalVariables.slotNumber;
  const targetSlot = hints.txBlockHeader.globalVariables.slotNumber;
  const isFirstBlockInCheckpoint = prevSlot !== targetSlot;

  if (isFirstBlockInCheckpoint) {
    // Previous block is in a different checkpoint (different slot) ⇒ sponge was re-initialized.
    const initSpongeBuffer = SpongeBlob.init().toBuffer();
    if (!hints.previousBlockEndSpongeBlob.toBuffer().equals(initSpongeBuffer)) {
      throw new Error(
        `First block in checkpoint (prev slot ${prevSlot} differs from target slot ${targetSlot}): ` +
          `previousBlockEndSpongeBlob must equal SpongeBlob.init()`,
      );
    }
  } else {
    // Same checkpoint ⇒ the sponge must squeeze to the previous block's published spongeBlobHash.
    // This is the core soundness check — without it, the attacker could forge any sponge state.
    const squeezed = await hints.previousBlockEndSpongeBlob.clone().squeeze();
    if (!squeezed.equals(hints.previousBlockHeader.spongeBlobHash)) {
      throw new Error(
        `previousBlockEndSpongeBlob does not squeeze to previousBlockHeader.spongeBlobHash: ` +
          `computed ${squeezed}, expected ${hints.previousBlockHeader.spongeBlobHash}`,
      );
    }
  }

  return isFirstBlockInCheckpoint;
}
