import { Fr } from '@aztec-labs/aztec.js/fields';
import { ARCHIVE_HEIGHT, DomainSeparator, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import { BlockNumber, SlotNumber, TreeLeafIndex } from '@aztec-labs/foundation/branded-types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { GasFees } from '@aztec-labs/stdlib/gas';
import { AppendOnlyTreeSnapshot, NullifierLeaf, NullifierLeafPreimage } from '@aztec-labs/stdlib/trees';
import { BlockHeader, GlobalVariables, PartialStateReference, StateReference } from '@aztec-labs/stdlib/tx';

import { describe, expect, it } from '@jest/globals';

import { testConstrained } from './constrained.js';
import {
  assertIsFrozenTip,
  verifyArchiveMembership,
  verifyL1ToL2MessageMembership,
  verifyNullifierNonMembership,
  verifyTxEffectsTreeMembership,
} from './membership.js';
import { frozenTipFixture } from './testing/frozen_tip.js';
import { nullifierTreeFixture } from './testing/nullifier_tree.js';
import { SparseTree } from './testing/sparse_tree.js';

const NULLIFIER = new Fr(1000);

function leaf(nullifier: Fr, nextNullifier: Fr = Fr.ZERO, nextIndex = 0n): NullifierLeafPreimage {
  return new NullifierLeafPreimage(new NullifierLeaf(nullifier), nextNullifier, nextIndex);
}

async function nullifierTree(leaves: NullifierLeafPreimage[]) {
  const { root, witness } = await nullifierTreeFixture(leaves);
  return { root: testConstrained(root), witness };
}

describe('verifyNullifierNonMembership', () => {
  // Before the insert, the low leaf skips over the nullifier to the next leaf, so it is the low leaf of the nullifier
  // and of no other key. The insert appends the nullifier and points the low leaf at it.
  const low = NULLIFIER.sub(new Fr(1));
  const next = leaf(NULLIFIER.add(new Fr(1)));
  const beforeInsert = [leaf(low, next.leaf.nullifier, 1n), next];
  const afterInsert = [leaf(low, NULLIFIER, 2n), next, leaf(NULLIFIER, next.leaf.nullifier, 1n)];

  it('accepts the low leaf of a nullifier that the tree does not hold', async () => {
    const { root, witness } = await nullifierTree(beforeInsert);

    await expect(verifyNullifierNonMembership(NULLIFIER, witness(0), root)).resolves.toBeUndefined();
  });

  it('accepts the rightmost leaf as the low leaf of a nullifier above every key', async () => {
    const { root, witness } = await nullifierTree([leaf(low)]);

    await expect(verifyNullifierNonMembership(NULLIFIER, witness(0), root)).resolves.toBeUndefined();
  });

  it('refuses the zero nullifier', async () => {
    const { root, witness } = await nullifierTree(beforeInsert);

    await expect(verifyNullifierNonMembership(Fr.ZERO, witness(0), root)).rejects.toThrow(
      'Cannot prove non-inclusion for zero nullifier',
    );
  });

  // The empty leaf at an unused index is in the tree and skips over every key.
  it('refuses an empty leaf at an unused index as the low leaf', async () => {
    const { root, witness } = await nullifierTree([...afterInsert, NullifierLeafPreimage.empty()]);

    await expect(verifyNullifierNonMembership(NULLIFIER, witness(3), root)).rejects.toThrow(
      'Low-nullifier leaf is empty',
    );
  });

  it('refuses a low leaf that is not below the nullifier', async () => {
    const { root, witness } = await nullifierTree(afterInsert);

    await expect(verifyNullifierNonMembership(NULLIFIER, witness(2), root)).rejects.toThrow(
      `Low-nullifier witness ${NULLIFIER} is not below nullifier ${NULLIFIER}`,
    );
  });

  it('refuses the current low leaf of a nullifier that the tree holds', async () => {
    const { root, witness } = await nullifierTree(afterInsert);

    await expect(verifyNullifierNonMembership(NULLIFIER, witness(0), root)).rejects.toThrow(
      `Low-nullifier witness for ${NULLIFIER} does not skip over it`,
    );
  });

  // The low leaf and path from before the insert pass every range check. Only the root that holds the nullifier
  // refuses them.
  it('refuses a stale low leaf from before the nullifier was inserted', async () => {
    const before = await nullifierTree(beforeInsert);
    const after = await nullifierTree(afterInsert);

    await expect(verifyNullifierNonMembership(NULLIFIER, before.witness(0), after.root)).rejects.toThrow(
      `Membership witness verification failed for low-nullifier for ${NULLIFIER}`,
    );
  });
});

describe('assertIsFrozenTip', () => {
  it('accepts the latest block of the frozen archive', async () => {
    const { frozenArchiveRoot, frozenTip, frozenTipMembershipWitness } = await frozenTipFixture();

    await expect(
      assertIsFrozenTip(testConstrained(frozenArchiveRoot), frozenTip, frozenTipMembershipWitness),
    ).resolves.toBe(frozenTip);
  });

  it('refuses a header that the frozen archive does not hold', async () => {
    const { frozenArchiveRoot, frozenTipMembershipWitness } = await frozenTipFixture();
    const { frozenTip: other } = await frozenTipFixture({
      state: new StateReference(new AppendOnlyTreeSnapshot(Fr.random(), 1), PartialStateReference.empty()),
    });

    await expect(
      assertIsFrozenTip(testConstrained(frozenArchiveRoot), other, frozenTipMembershipWitness),
    ).rejects.toThrow(`Membership witness verification failed for block hash ${await other.hash()}`);
  });

  // The zero leaf names the check that the archive holds no block after the tip.
  it('refuses a member of the frozen archive that a later block follows', async () => {
    const { frozenArchiveRoot, frozenTip, frozenTipMembershipWitness } = await frozenTipFixture({ laterBlocks: 1 });

    await expect(
      assertIsFrozenTip(testConstrained(frozenArchiveRoot), frozenTip, frozenTipMembershipWitness),
    ).rejects.toThrow(`Membership witness verification failed for block hash ${Fr.ZERO}`);
  });
});

// The enclave runs the oxide-lib-tee original of this code against the @aztec-labs versions of oxide-lib-tee, and
// oxide-lib runs its copy against its own versions. The fixed values come from the enclave build. A failure means that
// the copy no longer computes what the enclave computes.
describe('membership fixed vectors', () => {
  const LEAVES = [1, 2, 3, 4, 5].map(n => new Fr(n));
  const INDEX = 3;
  const fixedRoot = (root: string) => testConstrained(Fr.fromHexString(root));

  it('verifies a fixed archive leaf against its fixed root', async () => {
    const tree = await SparseTree.build(ARCHIVE_HEIGHT, LEAVES, DomainSeparator.MERKLE_HASH);
    const root = fixedRoot('0x0f63bcf1c3313933e0738a0dcc13bc043ebeda280910bc6a86a843433cd0f135');
    await expect(verifyArchiveMembership(LEAVES[INDEX], tree.membershipWitness(INDEX), root)).resolves.toBeUndefined();
  });

  it('verifies a fixed L1 to L2 message against its fixed root', async () => {
    const tree = await SparseTree.build(L1_TO_L2_MSG_TREE_HEIGHT, LEAVES, DomainSeparator.MERKLE_HASH);
    const root = fixedRoot('0x067b8794d5496291e39b583d51d47d852f074a402ffe8870382300e673c220c1');
    await expect(
      verifyL1ToL2MessageMembership(LEAVES[INDEX], tree.membershipWitness(INDEX), root),
    ).resolves.toBeUndefined();
  });

  it('verifies a fixed tx effects tree leaf against its fixed root', async () => {
    const tree = await SparseTree.build(3, LEAVES, DomainSeparator.TX_EFFECTS_TREE);
    const root = fixedRoot('0x054b035f521e0549575bc1b82ab4d9a8ce200368a7f8dd17eecee71832a8d282');
    await expect(
      verifyTxEffectsTreeMembership(LEAVES[INDEX], BigInt(INDEX), tree.siblingPath(INDEX), root),
    ).resolves.toBeUndefined();
  });

  it('hashes a fixed block header to its fixed archive leaf', async () => {
    const snapshot = (n: number) => new AppendOnlyTreeSnapshot(new Fr(n), TreeLeafIndex(n + 1));
    const header = BlockHeader.from({
      lastArchive: snapshot(10),
      state: new StateReference(snapshot(20), new PartialStateReference(snapshot(30), snapshot(40), snapshot(50))),
      spongeBlobHash: new Fr(60),
      txEffectsTreeRoot: new Fr(70),
      globalVariables: new GlobalVariables(
        new Fr(1),
        new Fr(2),
        BlockNumber(3),
        SlotNumber(4),
        5n,
        EthAddress.fromString('0x4444444444444444444444444444444444444444'),
        AztecAddress.fromStringUnsafe('0x132b613ca77c394cadf3e3af8913a5c43cf83a2bba2ca3c9aaa484c336b5cba9'),
        new GasFees(6n, 7n),
      ),
      totalFees: new Fr(80),
      totalManaUsed: new Fr(90),
    });
    expect((await header.hash()).toString()).toBe('0x1544e26cb14e56ddedf8fcad83e5571711d273274329961f240c477b3e7e32b6');
  });

  it('verifies a fixed nullifier low leaf against its fixed root', async () => {
    const { witness } = await nullifierTreeFixture([leaf(new Fr(999), new Fr(1001), 1n), leaf(new Fr(1001))]);
    const root = fixedRoot('0x2cc16126e9c9ed1cf289e809d7582c40db1b9592886a6b6f08b4ef0c3fb52701');
    await expect(verifyNullifierNonMembership(new Fr(1000), witness(0), root)).resolves.toBeUndefined();
  });
});
