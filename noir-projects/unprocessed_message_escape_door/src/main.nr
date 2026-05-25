//! The purpose of this circuit is twofold:
//! 1. Prove the message was not processed (not included in a block before the rollup got frozen),
//! 2. ensure that the "message owner" (`l2_recipient`) initiated the withdraw by verifying a signature.
//!
//! Note 1: Message inclusion proof is performed in Solidity because the message is unprocessed and hence is not in
//! the `frozen_archive`.
//! Note 2: We need to perform 1. because if we didn't do so then a frozen message could be double spend via both
//!         the frozen message and the unprocessed message paths.

use std::embedded_curve_ops::{EmbeddedCurvePoint, EmbeddedCurveScalar};

use schnorr::assert_valid_signature;

use asserted_token_lib::content_hash::{CONSTANT_SECRET, get_claim_content_hash};
use aztec::{
    hash::{compute_l1_to_l2_message_hash, compute_l1_to_l2_message_nullifier, compute_secret_hash},
    protocol::{
        abis::block_header::BlockHeader,
        address::{AztecAddress, EthAddress, PartialAddress},
        constants::ARCHIVE_HEIGHT,
        hash::{compute_siloed_nullifier, poseidon2_hash_with_separator},
        public_keys::PublicKeys,
        traits::ToField,
    },
};
use escape_door_lib::assert_block_header_is_frozen_archive_tip;

// Domain separator for the per-deposit authorization signature under `tpk_m`.
pub global DOM_SEP__UNPROCESSED_MESSAGE_AUTH: u32 = 0xF40C5D55;

fn main(
    // ===== Public inputs =====
    chain_id: pub Field,
    rollup_version: pub Field,
    // Could technically be a private input, since the portal verifies the TEE signed the message and our TEE would not
    // sign an illegitimate one. We pass it as a public input anyway to make the security of it more obvious.
    l1_portal: pub EthAddress,
    frozen_archive_root: pub Field,
    amount: pub u128,
    // Recipient of the funds. Public so the L1 portal binds it and an attacker cannot replay the proof with
    // a different recipient.
    l1_recipient: pub EthAddress,
    message_hash: pub Field,
    message_leaf_index: pub Field,
    // ===== Private inputs =====
    // Can be private as any wrong value affects the recomputed message hash and fails the equality check below.
    l2_token: AztecAddress,
    // Tip of the chain at the time of `frozen_archive`. Can be private as below we constrain it's the tip.
    block_header: BlockHeader,
    block_header_archive_sibling_path: [Field; ARCHIVE_HEIGHT],
    message_secret: Field,
    l2_recipient: AztecAddress,
    l2_recipient_public_keys: PublicKeys,
    l2_recipient_partial_address: PartialAddress,
    // Signature constructed over the message and `l1_recipient` using l`2_recipient`'s `tsk` (usage of `tsk` is
    // arbitrary - we just needed to use some key from the `l2_recipient`s address preimage)
    signature: (EmbeddedCurveScalar, EmbeddedCurveScalar),
) -> pub Field {
    // 1. CONSTRAINING MESSAGE WAS NOT PROCESSED

    // 1.1 Anchor `block_header` to the rightmost leaf of the frozen archive.
    assert_block_header_is_frozen_archive_tip(
        block_header,
        block_header_archive_sibling_path,
        frozen_archive_root,
    );

    // 1.2 Prove the rollup has never absorbed the message and hence that the message is unprocessed.
    //
    // We use ">=" and not ">" as next_available_leaf_index corresponds to the next smallest unused leaf index in
    // the tree of the provided block header.
    assert(
        message_leaf_index as u128
            >= block_header.state.l1_to_l2_message_tree.next_available_leaf_index as u128,
        "attempting to claim a processed message via the unprocessed message escape door",
    );

    // 2. VERIFYING L2_RECIPIENT SIGNATURE

    // 2.1 Recompute the L1->L2 deposit message exactly as `TEEPortal.sol::deposit` did and assert it matches
    //    the public-input `message_hash`.
    let content_hash = get_claim_content_hash(message_secret, l2_recipient, amount);
    let secret_hash = compute_secret_hash(CONSTANT_SECRET);
    let recomputed_message_hash = compute_l1_to_l2_message_hash(
        l1_portal,
        chain_id,
        l2_token,
        rollup_version,
        content_hash,
        secret_hash,
        message_leaf_index,
    );
    assert(
        recomputed_message_hash == message_hash,
        "recomputed message hash does not match public input",
    );

    // 2.2 Constrain that the provided public keys correspond to the `l2_recipient`.
    let derived_recipient =
        AztecAddress::compute(l2_recipient_public_keys, l2_recipient_partial_address);
    assert_eq(l2_recipient, derived_recipient, "public keys do not match l2_recipient");

    // 2.3 Verify the L2 recipient signed the auth message with its own `tsk_m`. The auth message commits to both
    //    `message_hash` and `l1_recipient` so that the signature cannot be replayed.
    let auth_message = poseidon2_hash_with_separator(
        [message_hash, l1_recipient.to_field()],
        DOM_SEP__UNPROCESSED_MESSAGE_AUTH,
    );
    let tag_pk: EmbeddedCurvePoint = l2_recipient_public_keys.tpk_m.inner.to_embedded();
    assert_valid_signature(tag_pk, signature, auth_message);

    // 3. RETURN THE SILOED CLAIM NULLIFIER
    //
    // 3.1 We could use the message hash directly as the TEEPortal nullifier, but computing the siloed message
    // nullifier and sharing the nullifier set with the frozen-message path guarantees the two paths cannot
    // double-spend the same deposit.
    let inner_nullifier = compute_l1_to_l2_message_nullifier(message_hash, CONSTANT_SECRET);
    compute_siloed_nullifier(l2_token, inner_nullifier)
}

#[test]
fn ts_signature_verifies() {
    // Pinned regression vector: a signature produced by `signUnprocessedMessageExitAuth` (see
    // `yarn-project/oxide-client/src/escape_door_signature.ts`) for a fixed deterministic input
    // (captured in `escape_door_signature.test.ts`). If this test fails, the TS signer and this
    // Noir lib disagree on the challenge construction or the DST constant.
    let pk = EmbeddedCurvePoint {
        x: 0x1e80aee3834e1297b47c859a4a26339b5c7c4c4096342b360e2b7ba402d1873e,
        y: 0x0e3faf018f2e20f0811785d35bd8491f32e42833ede83ca1a5f3e1975ce7e25e,
    };
    let sig_s = EmbeddedCurveScalar::new(
        0x9835ac6908f101d51fcafa1f69c3ed90,
        0x25f68a16e3d5558f41a12400803f7046,
    );
    let sig_e = EmbeddedCurveScalar::new(
        0x8668cd597813ef859caad71eba780eaf,
        0x1f72d98406accbe960f28f35c5a85310,
    );
    let auth_message: Field = 0x2d4696dff604789748f9187ed7154e1cf27a254dfc99bebaaa1797964b9cbfe1;
    assert_valid_signature(pk, (sig_s, sig_e), auth_message);
}
