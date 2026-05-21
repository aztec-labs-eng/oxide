use asserted_token_lib::content_hash::{CONSTANT_SECRET, get_claim_content_hash};
use aztec::{
    hash::{compute_l1_to_l2_message_hash, compute_secret_hash},
    protocol::{
        abis::block_header::BlockHeader,
        address::{AztecAddress, EthAddress},
        constants::ARCHIVE_HEIGHT,
        traits::ToField,
    },
};
use escape_door_lib::assert_block_header_is_frozen_archive_tip;

fn main(
    // ===== Public inputs =====
    // Order must match the layout `TEEPortal.withdrawUnprocessedMessage` builds: `[chain_id, rollup_version,
    //   l1_portal, frozen_archive_root, amount, l1_recipient, message_hash, message_leaf_index]`.
    chain_id: pub Field,
    rollup_version: pub Field,
    // The originating L1 portal. Public so the L1 portal can constrain it to `address(this)` when
    // rebuilding the public-input vector: only the portal itself can write messages tagged with its
    // own address to the inbox, so binding `l1_portal` to the calling contract is the simplest way
    // to pin the proof to a specific deposit flow. `contract_address` (the L2 token contract) stays
    // private - it's still recomputed into the message hash below, but is bound transitively via
    // `l1_portal` (each L1 portal pairs 1-to-1 with one L2 contract by construction).
    l1_portal: pub EthAddress,
    frozen_archive_root: pub Field,
    amount: pub u128,
    // The L1 refund target. Public so the L1 portal binds it byte-for-byte: without this an
    // observer could lift the proof out of the mempool and resubmit it with their own
    // `l1_recipient` to redirect the refund.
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
    // under `frozen_archive_root` - the boundary step 3 reads.
    block_header: BlockHeader,
    block_header_archive_sibling_path: [Field; ARCHIVE_HEIGHT],
    shared_secret: Field,
    l2_recipient: AztecAddress,
) -> pub () {
    // `l1_recipient` is in the public-input vector via `pub` above; the reference here just
    // silences the unused-parameter warning, since the circuit only needs the binding.
    let _ = l1_recipient.to_field();

    // 1. Anchor `block_header` to the rightmost leaf of the frozen archive. The append-only L1->L2 message tree means
    //    its `next_available_leaf_index` only ever grows, so the tip's value is the maximum reachable under
    //    `frozen_archive_root`. Without this anchor a prover could pick an earlier block with a smaller
    //    `next_available_leaf_index` and trivially clear the boundary check in step 3, refunding deposits the rollup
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

    // 3. `message_leaf_index >= next_available_leaf_index_at_tip` proves the rollup's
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
