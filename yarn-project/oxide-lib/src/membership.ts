// Merkle membership-witness verification helpers.
import { Fr } from '@aztec/aztec.js/fields';
import { ARCHIVE_HEIGHT, DomainSeparator, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec/constants';
import { poseidon2Hash, poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import type { BaseFr } from '@aztec/foundation/curves/bn254';
import { MembershipWitness, computeRootFromSiblingPath } from '@aztec/foundation/trees';
import type { NullifierMembershipWitness, PublicDataWitness } from '@aztec/stdlib/trees';
import type { BlockHeader } from '@aztec/stdlib/tx';

type BufHasher = (left: Buffer, right: Buffer) => Promise<Buffer>;

/** Build a buffer-space sibling-path hasher backed by `poseidon2_hash_with_separator(separator)`.
 *  The noir-side `merkle_tree::*_merkle_hash` family all instantiates from this same shape, just
 *  with a different `DomainSeparator` constant per tree. */
function makeBufHasher(separator: number): BufHasher {
  return async (left, right) => {
    const hash = await poseidon2HashWithSeparator([Fr.fromBuffer(left), Fr.fromBuffer(right)], separator);
    return hash.toBuffer();
  };
}

// One BufHasher per tree, each matching the noir helper the corresponding tree's circuits use:
//   - default `merkle_hash`          → archive, L1->L2 message
//   - `nullifier_merkle_hash`        → nullifier tree (membership of low leaves)
//   - `public_data_merkle_hash`      → public-data tree
const merkleHashBuffers = makeBufHasher(DomainSeparator.MERKLE_HASH);
const nullifierMerkleHashBuffers = makeBufHasher(DomainSeparator.NULLIFIER_MERKLE);
const publicDataMerkleHashBuffers = makeBufHasher(DomainSeparator.PUBLIC_DATA_MERKLE);

/**
 * A tree-agnostic primitive to verify that `leaf` is the leaf at `leafIndex` of a Merkle tree of
 * height `N` rooted at `expectedRoot`, by hashing it up the supplied `siblingPath`. Throws with
 * a `label`-tagged error on mismatch so the caller can tell which check failed when multiple are
 * in play.
 *
 * `N` is inferred from `siblingPath: Tuple<Fr, N>`, so a witness of the wrong height fails to
 * type-check at the call site.
 */
async function verifyMembership<N extends number>({
  leaf,
  witness,
  expectedRoot,
  label,
  hasher,
}: {
  leaf: Fr;
  witness: MembershipWitness<N>;
  expectedRoot: Fr;
  label: string;
  hasher: BufHasher;
}): Promise<void> {
  const computedRoot = await computeRootFromSiblingPath(
    leaf.toBuffer(),
    witness.siblingPath.map(f => f.toBuffer()),
    Number(witness.leafIndex),
    hasher,
  );
  if (!Fr.fromBuffer(computedRoot).equals(expectedRoot)) {
    throw new Error(`Membership witness verification failed for ${label}`);
  }
}

/** Verify `blockHash` is at `witness.leafIndex` of the archive tree rooted at `expectedRoot`.
 *  Accepts any BN254 scalar (BlockHash extends BaseFr, not Fr, in v5 — this keeps the helper
 *  reusable for both branded and plain values). */
export async function verifyArchiveMembership({
  blockHash,
  witness,
  expectedRoot,
  label,
}: {
  blockHash: BaseFr;
  witness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  expectedRoot: Fr;
  label: string;
}): Promise<void> {
  await verifyMembership<typeof ARCHIVE_HEIGHT>({
    leaf: new Fr(blockHash.toBuffer()),
    witness,
    expectedRoot,
    label,
    hasher: merkleHashBuffers,
  });
}

/**
 * TS-side mirror of `refund_lib::assert_block_header_is_frozen_archive_tip`. Constrains
 * `anchorBlockHeader` to be the right-most leaf of the archive whose root is `frozenArchiveRoot`.
 */
export async function verifyAnchorBlockIsFrozenArchiveTip({
  anchorBlockHeader,
  archiveMembershipWitness,
  frozenArchiveRoot,
}: {
  anchorBlockHeader: BlockHeader;
  archiveMembershipWitness: MembershipWitness<typeof ARCHIVE_HEIGHT>;
  frozenArchiveRoot: Fr;
}): Promise<void> {
  const blockHash = await anchorBlockHeader.hash();
  const witness = new MembershipWitness<typeof ARCHIVE_HEIGHT>(
    ARCHIVE_HEIGHT,
    BigInt(anchorBlockHeader.getBlockNumber()),
    archiveMembershipWitness.siblingPath,
  );
  await verifyArchiveMembership({
    blockHash,
    witness,
    expectedRoot: frozenArchiveRoot,
    label: 'frozen archive tip',
  });
  await verifyArchiveMembership({
    blockHash: Fr.zero(),
    witness,
    expectedRoot: anchorBlockHeader.lastArchive.root,
    label: 'frozen archive tip was previously zero',
  });
}

/**
 * Verify `messageHash` is the leaf at `witness.leafIndex` of the L1->L2 message tree rooted at
 * `expectedRoot`. The sibling-path height is enforced at the type level by
 * `MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>`.
 */
export async function verifyL1ToL2MessageMembership({
  messageHash,
  witness,
  expectedRoot,
  label,
}: {
  messageHash: Fr;
  witness: MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>;
  expectedRoot: Fr;
  label: string;
}): Promise<void> {
  await verifyMembership<typeof L1_TO_L2_MSG_TREE_HEIGHT>({
    leaf: messageHash,
    witness,
    expectedRoot,
    label,
    hasher: merkleHashBuffers,
  });
}

/**
 * Verify a `PublicDataWitness` against `expectedRoot`. The leaf is the
 * `poseidon2(leafPreimage.toHashInputs())` the public-data tree stores; sibling-path height is
 * pinned to `PUBLIC_DATA_TREE_HEIGHT` by the witness type.
 */
export async function verifyPublicDataMembership(args: {
  witness: PublicDataWitness;
  expectedRoot: Fr;
  label: string;
}): Promise<void> {
  const leafHash = await poseidon2Hash(args.witness.leafPreimage.toHashInputs());
  await verifyMembership({
    leaf: leafHash,
    witness: args.witness.withoutPreimage(),
    expectedRoot: args.expectedRoot,
    label: args.label,
    hasher: publicDataMerkleHashBuffers,
  });
}

/**
 * Prove that `nullifier` is NOT a leaf in the nullifier tree rooted at `nullifierRoot`, using the
 * low-leaf witness.
 */
export async function verifyNullifierNonMembership({
  nullifier,
  lowLeafWitness,
  nullifierRoot,
  label = `low-nullifier for ${nullifier}`,
}: {
  nullifier: Fr;
  lowLeafWitness: NullifierMembershipWitness;
  nullifierRoot: Fr;
  label?: string;
}): Promise<void> {
  // 1. `nullifier != 0` — `Fr.zero()` is the canonical empty-slot sentinel and cannot be proven absent,
  if (nullifier.isZero()) {
    throw new Error('Cannot prove non-inclusion for zero nullifier');
  }

  // 2. the low leaf is non-empty — empty leaves are padding occupying the tree's untouched indices
  //    and have `nullifier == 0` with `nextKey == 0`, so they would vacuously satisfy the bound
  //    checks below and let any target slip through; they are never a valid low leaf,
  const leafPreimage = lowLeafWitness.leafPreimage;
  if (leafPreimage.leaf.isEmpty()) {
    throw new Error('Low-nullifier leaf is empty');
  }

  // 3. `lowLeaf.nullifier < nullifier` (low leaf is strictly below the target),
  const lowNullifier = leafPreimage.leaf.nullifier;
  if (!lowNullifier.lt(nullifier)) {
    throw new Error(`Low-nullifier witness ${lowNullifier} is not below nullifier ${nullifier}`);
  }

  // 4. either the low leaf is the rightmost (`nextIndex == 0`) or `nullifier < lowLeaf.nextKey`
  //    (the target falls in the gap the low leaf skips over),
  const nextNullifier = leafPreimage.nextKey;
  if (leafPreimage.nextIndex !== 0n && !nullifier.lt(nextNullifier)) {
    throw new Error(`Low-nullifier witness for ${nullifier} does not skip over it`);
  }

  // 5. the low leaf is actually in the tree (membership proof of its `poseidon2(toHashInputs())`).
  const leafHash = await poseidon2Hash(leafPreimage.toHashInputs());
  await verifyMembership({
    leaf: leafHash,
    witness: lowLeafWitness.withoutPreimage(),
    expectedRoot: nullifierRoot,
    label,
    hasher: nullifierMerkleHashBuffers,
  });
}
