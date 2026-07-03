//! See [Frozen Notes Refund](../../../engineering-design-docs/oxide.md#3-frozen-notes-refund) in engineering-design-docs/oxide.md.

mod tests;

use std::embedded_curve_ops::{
    EmbeddedCurvePoint, EmbeddedCurveScalar, fixed_base_scalar_mul as derive_public_key,
};

use schnorr::assert_valid_signature;

use aztec::protocol::{
    abis::{block_header::BlockHeader, nullifier_leaf_preimage::NullifierLeafPreimage},
    address::{AztecAddress, EthAddress, PartialAddress},
    constants::{ARCHIVE_HEIGHT, DOM_SEP__NHK_M, NOTE_HASH_TREE_HEIGHT, NULLIFIER_TREE_HEIGHT},
    hash::{
        compute_app_siloed_secret_key, compute_siloed_note_hash, compute_siloed_nullifier,
        compute_unique_note_hash, poseidon2_hash_with_separator,
    },
    merkle_tree::{
        check_membership, check_non_membership_with_hasher, MembershipWitness,
        nullifier_merkle_hash,
    },
    public_keys::{hash_public_key, PublicKeys},
    scalar::Scalar,
    traits::ToField,
};
use oxide_lib::constants::{
    BALANCES_STORAGE_SLOT, DOM_SEP__FROZEN_NOTES_AUTH, MAX_FROZEN_NOTES_PER_REFUND,
};
use oxide_token_lib::note::{compute_inner_note_hash, compute_inner_nullifier};
use refund_lib::assert_block_header_is_frozen_archive_tip;

// One note to spend, plus hints and the owner's auth signature.
pub struct InputNote {
    pub amount: u128,
    pub randomness: Field,
    pub note_nonce: Field,
    pub note_membership_witness: MembershipWitness<NOTE_HASH_TREE_HEIGHT>,
    pub low_nullifier_preimage: NullifierLeafPreimage,
    pub low_nullifier_membership_witness: MembershipWitness<NULLIFIER_TREE_HEIGHT>,
    pub owner: AztecAddress,
    pub public_keys: PublicKeys,
    pub partial_address: PartialAddress,
    pub nhk_m: Scalar,
    // `PublicKeys` contains only `tpk_m_hash` so we need to feed in the full point as well.
    pub owner_tpk_m: EmbeddedCurvePoint,
    // Signature constructed over the unique note hash and `l1_recipient` using `owner`'s `tsk_m` (usage of
    // `tsk_m` is arbitrary - we just needed to use some key from the `owner`'s address preimage). Acts as a
    // second authorization factor alongside `nhk_m`.
    pub auth_signature: (EmbeddedCurveScalar, EmbeddedCurveScalar),
}

fn main(
    // ===== Public inputs =====
    // The following 3 values are not used in the circuit logic but we need them to be a public input such that
    // the proof is not replayable on a different deployment.
    _chain_id: pub Field,
    _rollup_version: pub Field,
    _l1_portal: pub EthAddress,
    l2_token: pub AztecAddress,
    frozen_archive_root: pub Field,
    amount: pub u128,
    // User-funded tip the L1 portal deducts from `amount` and pays to whoever submits the refund tx.
    processor_tip: pub u128,
    // Recipient of the funds. Public so that an attacker cannot replay the proof with a different recipient.
    l1_recipient: pub EthAddress,
    // ===== Private inputs =====
    // Tip of the chain at the time of `frozen_archive`. Can be private as below we constrain it's the tip.
    block_header: BlockHeader,
    block_header_archive_sibling_path: [Field; ARCHIVE_HEIGHT],
    notes: [InputNote; MAX_FROZEN_NOTES_PER_REFUND],
) -> pub [Field; MAX_FROZEN_NOTES_PER_REFUND] {
    assert(processor_tip <= amount, "processor_tip exceeds refund amount");
    assert(l1_recipient != EthAddress::zero(), "l1_recipient must be non-zero");

    // 1. ANCHORING THE BLOCK HEADER TO THE FROZEN ARCHIVE
    //
    // Without this, an attacker could double-spend a note by spending it before the rollup got frozen and
    // then re-escaping it here against an older block header whose nullifier tree predates the original spend.
    assert_block_header_is_frozen_archive_tip(
        block_header,
        block_header_archive_sibling_path,
        frozen_archive_root,
    );
    let note_hash_tree_root = block_header.state.partial.note_hash_tree.root;
    let nullifier_tree_root = block_header.state.partial.nullifier_tree.root;

    // 2. CONSTRAINING EACH NOTE

    let mut siloed_nullifiers = [0; MAX_FROZEN_NOTES_PER_REFUND];
    let mut sum: u128 = 0;

    for i in 0..MAX_FROZEN_NOTES_PER_REFUND {
        let n = notes[i];

        // Verify the note exists in the note hash tree and that it has not been spent (nullifier non-inclusion)
        let derived_owner = AztecAddress::compute(n.public_keys, n.partial_address);
        let derived_npk_m = derive_public_key(n.nhk_m);
        let nhk_app = compute_app_siloed_secret_key(n.nhk_m, l2_token, DOM_SEP__NHK_M as Field);

        let inner_note_hash =
            compute_inner_note_hash(n.amount, n.owner, BALANCES_STORAGE_SLOT, n.randomness);
        let siloed_note_hash = compute_siloed_note_hash(l2_token, inner_note_hash);
        let unique_note_hash = compute_unique_note_hash(n.note_nonce, siloed_note_hash);

        let inner_nullifier = compute_inner_nullifier(unique_note_hash, nhk_app);
        let siloed_nullifier = compute_siloed_nullifier(l2_token, inner_nullifier);

        let note_in_tree = check_membership(
            unique_note_hash,
            n.note_membership_witness,
            note_hash_tree_root,
        );
        let low_leaf_present = !n.low_nullifier_preimage.is_empty();
        let (nullifier_not_in_tree, _, _) = check_non_membership_with_hasher(
            siloed_nullifier,
            n.low_nullifier_preimage,
            n.low_nullifier_membership_witness,
            nullifier_tree_root,
            nullifier_merkle_hash,
        );

        // The note owner signed the auth message with its own `tsk_m`. The auth message commits to
        // `unique_note_hash` (which bakes in amount, owner, randomness, storage slot, note nonce, and `l2_token`),
        // `l1_recipient`, and `processor_tip` so the signature cannot be replayed to a different destination nor
        // repackaged with an inflated tip.
        let auth_message = poseidon2_hash_with_separator(
            [unique_note_hash, l1_recipient.to_field(), processor_tip as Field],
            DOM_SEP__FROZEN_NOTES_AUTH,
        );

        // Run the checks only for real non-padding notes
        let is_not_padding_note = n.amount != 0;
        if is_not_padding_note {
            assert_eq(n.owner, derived_owner, "public keys do not match owner");
            assert_eq(
                hash_public_key(derived_npk_m),
                n.public_keys.npk_m_hash,
                "nhk_m does not match owner's npk_m",
            );
            assert_eq(
                hash_public_key(n.owner_tpk_m),
                n.public_keys.tpk_m_hash,
                "owner_tpk_m does not match owner's tpk_m_hash",
            );
            assert(note_in_tree, "note not present in note hash tree");
            assert(low_leaf_present, "low nullifier preimage is empty");
            assert(nullifier_not_in_tree, "nullifier already exists in nullifier tree");
            assert_valid_signature(n.owner_tpk_m, n.auth_signature, auth_message);
        }

        // 2.7 Active notes contribute their nullifier; padding emits 0 (matching the L1 padding layout).
        //     `sum` adds `n.amount` unconditionally because padding notes have amount 0 by definition.
        siloed_nullifiers[i] = if is_not_padding_note {
            siloed_nullifier
        } else {
            0
        };
        sum += n.amount;
    }

    assert_eq(sum, amount, "amount does not match sum of notes");

    siloed_nullifiers
}
