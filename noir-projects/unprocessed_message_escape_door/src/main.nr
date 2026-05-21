use std::embedded_curve_ops::{EmbeddedCurvePoint, EmbeddedCurveScalar};

use schnorr::assert_valid_signature;

use asserted_token_lib::content_hash::{CONSTANT_SECRET, get_claim_content_hash};
use aztec::{
    hash::{compute_l1_to_l2_message_hash, compute_secret_hash},
    protocol::{
        abis::block_header::BlockHeader,
        address::{AztecAddress, EthAddress, PartialAddress},
        constants::ARCHIVE_HEIGHT,
        hash::poseidon2_hash_with_separator,
        public_keys::PublicKeys,
        traits::ToField,
    },
};
use escape_door_lib::assert_block_header_is_frozen_archive_tip;

// Domain separator for the per-deposit authorization signature under `tpk_m`. Hand-picked 32-bit value
// distinct from every upstream `DOM_SEP__*` in `aztec::protocol::constants` and from the other escape doors'
// separators (`DOM_SEP__FORCED_EXIT_AUTH` in `frozen_notes_escape_door`, `DOM_SEP__FROZEN_MESSAGE_AUTH` in
// `frozen_message_escape_door`), so a signature minted for one escape route cannot be replayed in another
// and so this scheme's challenge digest cannot be confused with any other Poseidon2 hash the protocol computes.
pub global DOM_SEP__UNPROCESSED_MESSAGE_AUTH: u32 = 0xF40C5D55;

fn main(
    // ===== Public inputs =====
    // Order must match the layout `TEEPortal.withdrawUnprocessedMessage` builds: `[chain_id, rollup_version,
    //   l1_portal, frozen_archive_root, amount, l1_recipient, message_hash, message_leaf_index]`.
    chain_id: pub Field,
    rollup_version: pub Field,
    // This could technically be a private input as as we verify TEE signed the message (and our TEE would not sign
    // a message from a different portal) but we inject it as a public input here to make it more obvious that it's
    // legit.
    l1_portal: pub EthAddress,
    frozen_archive_root: pub Field,
    amount: pub u128,
    // The L1 refund target. Public so the L1 portal binds it byte-for-byte: without this an
    // observer could lift the proof out of the mempool and resubmit it with their own
    // `l1_recipient` to redirect the refund. Also bound into the signed auth message below so
    // an observed signature cannot be replayed against a different L1 address.
    l1_recipient: pub EthAddress,
    message_hash: pub Field,
    message_leaf_index: pub Field,
    // ===== Private inputs =====
    // L2 token contract bound into the L1->L2 message hash. Private - the on-chain message hash a
    // valid witness must match was constructed with the real L2 contract, so any other value flips
    // the recomputed hash and breaks the equality check below.
    contract_address: AztecAddress,
    // Block header anchored to `frozen_archive_root`. Step 1 constrains it to be the rightmost leaf in the
    // archive, which makes its `state.l1_to_l2_message_tree.next_available_leaf_index` the maximum reachable
    // under `frozen_archive_root` - the boundary step 5 reads.
    block_header: BlockHeader,
    block_header_archive_sibling_path: [Field; ARCHIVE_HEIGHT],
    shared_secret: Field,
    l2_recipient: AztecAddress,
    // `l2_recipient`'s address preimage. Together `(public_keys, partial_address)` hash to `l2_recipient`,
    // fixing which `tpk_m` is valid for the second-factor signature.
    l2_recipient_public_keys: PublicKeys,
    l2_recipient_partial_address: PartialAddress,
    // Grumpkin-Schnorr-Poseidon2 signature over `auth_message = poseidon2([message_hash, l1_recipient],
    // DOM_SEP__UNPROCESSED_MESSAGE_AUTH)` under `l2_recipient_public_keys.tpk_m`. Second authorization factor:
    // without `tsk_m`, knowledge of the deposit's `(shared_secret, l2_recipient, amount, message_leaf_index)`
    // transcript alone is no longer sufficient to mint a refund proof.
    signature: (EmbeddedCurveScalar, EmbeddedCurveScalar),
) -> pub () {
    // 1. Anchor `block_header` to the rightmost leaf of the frozen archive. The append-only L1->L2 message tree means
    //    its `next_available_leaf_index` only ever grows, so the tip's value is the maximum reachable under
    //    `frozen_archive_root`. Without this anchor a prover could pick an earlier block with a smaller
    //    `next_available_leaf_index` and trivially clear the boundary check in step 5, refunding deposits the rollup
    //    did absorb before freezing.
    assert_block_header_is_frozen_archive_tip(
        block_header,
        block_header_archive_sibling_path,
        frozen_archive_root,
    );

    let next_available_leaf_index =
        block_header.state.l1_to_l2_message_tree.next_available_leaf_index;

    // 2. Recompute the L1->L2 deposit message exactly as `TEEPortal.sol::deposit` did and assert it matches
    //    the public-input `message_hash`.
    let content_hash =
        get_claim_content_hash(shared_secret, l2_recipient, l1_portal, chain_id, amount);
    let secret_hash = compute_secret_hash(CONSTANT_SECRET);
    let recomputed_message_hash = compute_l1_to_l2_message_hash(
        l1_portal,
        chain_id,
        contract_address,
        rollup_version,
        content_hash,
        secret_hash,
        message_leaf_index,
    );
    assert(
        recomputed_message_hash == message_hash,
        "recomputed message hash does not match public input",
    );

    // 3. Bind `l2_recipient` to its address preimage. Together with step 2 (which pins `l2_recipient` into
    //    `message_hash` via the stealth recipient hash) this fixes which `tpk_m` is allowed to sign the
    //    auth message below.
    let derived_recipient =
        AztecAddress::compute(l2_recipient_public_keys, l2_recipient_partial_address);
    assert_eq(l2_recipient, derived_recipient, "public keys do not match l2_recipient");

    // 4. Verify the L2 recipient signed the auth message with its own `tsk_m`. The auth message commits to
    //    `message_hash` (the deposit identity) and `l1_recipient` (the refund target), so a signature minted
    //    for one refund cannot be replayed against a different L1 address.
    let auth_message = poseidon2_hash_with_separator(
        [message_hash, l1_recipient.to_field()],
        DOM_SEP__UNPROCESSED_MESSAGE_AUTH,
    );
    let tag_pk: EmbeddedCurvePoint = l2_recipient_public_keys.tpk_m.inner.to_embedded();
    assert_valid_signature(tag_pk, signature, auth_message);

    // 5. `message_leaf_index >= next_available_leaf_index_at_tip` proves the rollup's
    //    append-only L1->L2 message tree never absorbed this deposit before freezing. Equality
    //    counts as "unprocessed" (the leaf at exactly that index is also not yet populated).
    //    Cast both to u64 - the L1->L2 message tree is bounded to height 64 by
    //    `insert_subtree_root_to_snapshot`, so the indices comfortably fit. The tip anchor
    //    above guarantees `next_available_leaf_index` is the freeze block's value,
    //    and the L1 inbox formula `(checkpointNumber - INITIAL_CHECKPOINT_NUMBER) * SIZE + j`
    //    keeps `message_leaf_index` in the same u64 range.
    let next_available = next_available_leaf_index as u64;
    let message_index = message_leaf_index as u64;
    assert(
        message_index >= next_available,
        "message leaf index is below the freeze block's l1_to_l2_message_tree next available leaf index",
    );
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
