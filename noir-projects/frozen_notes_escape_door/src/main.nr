mod tests;

use std::embedded_curve_ops::{
    EmbeddedCurvePoint, EmbeddedCurveScalar, fixed_base_scalar_mul as derive_public_key,
};

use schnorr::assert_valid_signature;

use asserted_token_lib::note::{
    BALANCES_STORAGE_SLOT, compute_inner_note_hash, compute_inner_nullifier,
};
use aztec::protocol::{
    abis::{block_header::BlockHeader, nullifier_leaf_preimage::NullifierLeafPreimage},
    address::{AztecAddress, EthAddress, PartialAddress},
    constants::{ARCHIVE_HEIGHT, DOM_SEP__NHK_M, NOTE_HASH_TREE_HEIGHT, NULLIFIER_TREE_HEIGHT},
    hash::{
        compute_app_siloed_secret_key, compute_siloed_note_hash, compute_siloed_nullifier,
        compute_unique_note_hash, poseidon2_hash_with_separator,
    },
    merkle_tree::{check_membership, check_non_membership, MembershipWitness},
    point::Point,
    public_keys::PublicKeys,
    scalar::Scalar,
    traits::ToField,
};
use escape_door_lib::assert_block_header_is_frozen_archive_tip;

// Domain separator for the per-note authorization signature under `tpk_m`.
pub global DOM_SEP__FORCED_EXIT_AUTH: u32 = 0xF0E1AC72;

// Maximum number of notes that can be escaped in a single proof. Must match
// `FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT` on the L1 portal.
global FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT: u32 = 10;

// One note to spend, plus the data to prove its membership and its nullifier's non-membership. `amount == 0`
// marks the slot as padding: per-note checks are skipped and the slot emits a zero siloed nullifier.
pub struct InputNote {
    pub amount: u128,
    pub randomness: Field,
    // Note nonce assigned by the protocol when the note was inserted.
    pub note_nonce: Field,
    pub note_membership_witness: MembershipWitness<NOTE_HASH_TREE_HEIGHT>,
    pub low_nullifier_preimage: NullifierLeafPreimage,
    pub low_nullifier_membership_witness: MembershipWitness<NULLIFIER_TREE_HEIGHT>,
    pub owner: AztecAddress,
    // Owner's master public keys and partial address; together they hash to `owner`, fixing which `npk_m`
    // (and therefore which `nhk_m`) is valid for this note.
    pub public_keys: PublicKeys,
    pub partial_address: PartialAddress,
    pub nhk_m: Scalar,
    // Signature constructed over the unique note hash and `l1_recipient` using `owner`'s `tsk_m` (usage of
    // `tsk_m` is arbitrary - we just needed to use some key from the `owner`'s address preimage). Acts as a
    // second authorization factor alongside `nhk_m`.
    pub signature: (EmbeddedCurveScalar, EmbeddedCurveScalar),
}

fn main(
    // ===== Public inputs =====
    chain_id: pub Field,
    rollup_version: pub Field,
    l2_token: pub AztecAddress,
    frozen_archive_root: pub Field,
    total_note_amount: pub u128,
    // Recipient of the funds. Public so that an attacker cannot replay the proof with a different recipient.
    l1_recipient: pub EthAddress,
    // ===== Private inputs =====
    // Tip of the chain at the time of `frozen_archive`. Can be private as below we constrain it's the tip.
    block_header: BlockHeader,
    block_header_archive_sibling_path: [Field; ARCHIVE_HEIGHT],
    notes: [InputNote; FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT],
) -> pub [Field; FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT] {
    // `chain_id` and `rollup_version` are not used elsewhere in the circuit. Bind them so they're covered
    // by the proof's public-input vector (and hence by the TEE-signed digest the L1 portal verifies);
    // replay protection across chains and rollup versions is enforced on the L1 side.
    let _bound_chain_id = chain_id;
    let _bound_rollup_version = rollup_version;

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

    let mut siloed_nullifiers: [Field; FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT] =
        [0; FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT];
    let mut recomputed_total_note_amount: u128 = 0;

    for i in 0..FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT {
        let n = notes[i];

        // Verify the note exists in the note hash tree and that it has not been spent (nullifier non-inclusion)
        let derived_owner = AztecAddress::compute(n.public_keys, n.partial_address);
        let derived_npk_m: Point = derive_public_key(n.nhk_m).into();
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
        let (nullifier_not_in_tree, _, _) = check_non_membership(
            siloed_nullifier,
            n.low_nullifier_preimage,
            n.low_nullifier_membership_witness,
            nullifier_tree_root,
        );

        // The note owner signed the auth message with its own `tsk_m`. The auth message commits to both
        // `unique_note_hash` (which bakes in amount, owner, randomness, storage slot, note nonce, and `l2_token`) and
        // `l1_recipient` so that the signature cannot be replayed.
        let auth_message = poseidon2_hash_with_separator(
            [unique_note_hash, l1_recipient.to_field()],
            DOM_SEP__FORCED_EXIT_AUTH,
        );
        let tag_pk: EmbeddedCurvePoint = n.public_keys.tpk_m.inner.to_embedded();

        // Run the checks only for real non-padding notes
        let is_not_padding_note = n.amount != 0;
        if is_not_padding_note {
            assert_eq(n.owner, derived_owner, "public keys do not match owner");
            assert_eq(
                derived_npk_m,
                n.public_keys.npk_m.inner,
                "nhk_m does not match owner's npk_m",
            );
            assert(note_in_tree, "note not present in note hash tree");
            assert(low_leaf_present, "low nullifier preimage is empty");
            assert(nullifier_not_in_tree, "nullifier already exists in nullifier tree");
            assert_valid_signature(tag_pk, n.signature, auth_message);
        }

        // 2.7 Active notes contribute their nullifier; padding emits 0 (matching the L1 padding layout).
        //     `sum` adds `n.amount` unconditionally because padding notes have amount 0 by definition.
        siloed_nullifiers[i] = if is_not_padding_note {
            siloed_nullifier
        } else {
            0
        };
        recomputed_total_note_amount += n.amount;
    }

    assert_eq(recomputed_total_note_amount, total_note_amount, "total_note_amount does not match");

    siloed_nullifiers
}
