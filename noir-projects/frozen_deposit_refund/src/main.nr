//! See [Frozen Deposit Refund](../../../DESIGN.md#2-frozen-deposit-refund) in DESIGN.md.

mod tests;

use std::embedded_curve_ops::{EmbeddedCurvePoint, EmbeddedCurveScalar};

use schnorr::assert_valid_signature;

use asserted_token_lib::content_hash::{CONSTANT_SECRET, get_claim_content_hash};
use aztec::{
    hash::{compute_l1_to_l2_message_hash, compute_l1_to_l2_message_nullifier, compute_secret_hash},
    protocol::{
        abis::{block_header::BlockHeader, nullifier_leaf_preimage::NullifierLeafPreimage},
        address::{AztecAddress, EthAddress, PartialAddress},
        constants::{ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT, NULLIFIER_TREE_HEIGHT},
        hash::{compute_siloed_nullifier, poseidon2_hash_with_separator},
        merkle_tree::{
            check_membership, check_non_membership_with_hasher, MembershipWitness,
            nullifier_merkle_hash,
        },
        public_keys::{hash_public_key, PublicKeys},
        traits::ToField,
    },
};
use refund_lib::assert_block_header_is_frozen_archive_tip;

// Domain separator for the per-message authorization signature under `tpk_m`.
pub global DOM_SEP__FROZEN_DEPOSIT_AUTH: u32 = 0xF302E55A;

fn main(
    // ===== Public inputs =====
    chain_id: pub Field,
    rollup_version: pub Field,
    l1_portal: pub EthAddress,
    frozen_archive_root: pub Field,
    amount: pub u128,
    // Recipient of the funds. Public so that an attacker cannot replay the proof with a different recipient.
    l1_recipient: pub EthAddress,
    // ===== Private inputs =====
    // Can be private as we trust TEEPortal to not create a message for a different L2 token.
    l2_token: AztecAddress,
    // Tip of the chain at the time of `frozen_archive`. Can be private as below we constrain it's the tip.
    block_header: BlockHeader,
    block_header_archive_sibling_path: [Field; ARCHIVE_HEIGHT],
    message_secret: Field,
    l2_recipient: AztecAddress,
    l2_recipient_public_keys: PublicKeys,
    l2_recipient_partial_address: PartialAddress,
    message_leaf_index: Field,
    message_membership_sibling_path: [Field; L1_TO_L2_MSG_TREE_HEIGHT],
    low_nullifier_preimage: NullifierLeafPreimage,
    low_nullifier_membership_witness: MembershipWitness<NULLIFIER_TREE_HEIGHT>,
    // `l2_recipient`'s `tpk_m` in raw point form. `PublicKeys` only carries the hash digest `tpk_m_hash`,
    // so the raw point is supplied separately and constrained to match via `hash_public_key`. Used as the
    // verifying key for `signature` below.
    tpk_m: EmbeddedCurvePoint,
    // Signature constructed over the message and `l1_recipient` using `l2_recipient`'s `tsk` (usage of `tsk` is
    // arbitrary - we just needed to use some key from the `l2_recipient`s address preimage)
    auth_signature: (EmbeddedCurveScalar, EmbeddedCurveScalar),
) -> pub Field {
    // 1. CONSTRAINING MESSAGE WAS PROCESSED AND NOT YET CLAIMED

    // 1.1 Anchor `block_header` to the rightmost leaf of the frozen archive.
    assert_block_header_is_frozen_archive_tip(
        block_header,
        block_header_archive_sibling_path,
        frozen_archive_root,
    );

    let l1_to_l2_root = block_header.state.l1_to_l2_message_tree.root;
    let nullifier_tree_root = block_header.state.partial.nullifier_tree.root;

    // 1.2 Recompute the L1->L2 deposit message exactly as `TEEPortal.sol::deposit` did and prove it's in
    //     the inbox tree of the frozen archive tip at `message_leaf_index`.
    let content_hash = get_claim_content_hash(message_secret, l2_recipient, amount);
    let secret_hash = compute_secret_hash(CONSTANT_SECRET);
    let message_hash = compute_l1_to_l2_message_hash(
        l1_portal,
        chain_id,
        l2_token,
        rollup_version,
        content_hash,
        secret_hash,
        message_leaf_index,
    );
    assert(
        check_membership(
            message_hash,
            MembershipWitness {
                leaf_index: message_leaf_index,
                sibling_path: message_membership_sibling_path,
            },
            l1_to_l2_root,
        ),
        "deposit message not in l1_to_l2_message_tree at archive",
    );

    // 1.3 Prove the deposit has never been claimed by proving the corresponding nullifier does not exist in the
    //     nullifier tree of the frozen archive tip.
    let inner_nullifier = compute_l1_to_l2_message_nullifier(message_hash, CONSTANT_SECRET);
    let siloed_nullifier = compute_siloed_nullifier(l2_token, inner_nullifier);

    // Empty preimages pad nullifier batches and would trivially satisfy the low-leaf check, so the prover must supply
    // a real low-leaf for this active claim.
    assert(!low_nullifier_preimage.is_empty(), "low nullifier preimage is empty");
    // The nullifier tree is hashed with `nullifier_merkle_hash` (poseidon2 + DOM_SEP__NULLIFIER_MERKLE),
    // distinct from the default `merkle_hash` used for the note-hash and archive trees.
    let (nullifier_not_in_tree, _, _) = check_non_membership_with_hasher(
        siloed_nullifier,
        low_nullifier_preimage,
        low_nullifier_membership_witness,
        nullifier_tree_root,
        nullifier_merkle_hash,
    );
    assert(
        nullifier_not_in_tree,
        "deposit has already been claimed (nullifier exists in nullifier tree)",
    );

    // 2. VERIFYING L2_RECIPIENT SIGNATURE

    // 2.1 Constrain that the provided public keys correspond to the `l2_recipient`.
    let derived_recipient =
        AztecAddress::compute(l2_recipient_public_keys, l2_recipient_partial_address);
    assert_eq(l2_recipient, derived_recipient, "public keys do not match l2_recipient");

    // 2.2 Verify the L2 recipient signed the auth message with its own `tsk_m`. The auth message commits to both
    //     `message_hash` and `l1_recipient` so that the auth signature cannot be replayed.
    let auth_message = poseidon2_hash_with_separator(
        [message_hash, l1_recipient.to_field()],
        DOM_SEP__FROZEN_DEPOSIT_AUTH,
    );
    assert_eq(
        hash_public_key(tpk_m),
        l2_recipient_public_keys.tpk_m_hash,
        "tpk_m does not match l2_recipient's tpk_m_hash",
    );
    assert_valid_signature(tpk_m, auth_signature, auth_message);

    // 3. RETURN THE SILOED CLAIM NULLIFIER

    siloed_nullifier
}
