use asserted_token_lib::content_hash::{CONSTANT_SECRET, get_claim_content_hash};
use aztec::{
    hash::{compute_l1_to_l2_message_hash, compute_secret_hash},
    protocol::{
        abis::block_header::BlockHeader,
        address::{AztecAddress, EthAddress},
        constants::ARCHIVE_HEIGHT,
        merkle_tree::{check_membership, MembershipWitness},
        traits::{Hash, ToField},
    },
};

fn main(
    // ===== Public inputs =====
    // Order must match the layout `TEEPortal.withdrawUnprocessedMessage` builds: `[chain_id, rollup_version,
    //   contract_address, frozen_archive_root, amount, l1_recipient, message_hash, message_leaf_index,
    //   freeze_block_number]`.
    chain_id: pub Field,
    rollup_version: pub Field,
    contract_address: pub AztecAddress,
    frozen_archive_root: pub Field,
    amount: pub u128,
    l1_recipient: pub EthAddress,
    message_hash: pub Field,
    message_leaf_index: pub Field,
    freeze_block_number: pub Field,
    // ===== Private inputs =====
    // Block header anchored to `frozen_archive_root`. Pinned to the freeze block via the
    // `block_number == freeze_block_number` check below, so its
    // `state.l1_to_l2_message_tree.next_available_leaf_index` is the maximum reachable under `archive_root`.
    block_header: BlockHeader,
    block_header_archive_sibling_path: [Field; ARCHIVE_HEIGHT],
    // L1 portal that originated the deposit.
    l1_portal: EthAddress,
    message_secret: Field,
    l2_recipient: AztecAddress,
) -> pub () {
    // Bind `l1_recipient` into the public-input vector (the circuit doesn't otherwise constrain its value - the L1
    // portal uses it as the refund target).
    let _bound_recipient = l1_recipient.to_field();

    // 1a. Block header is in the pinned archive at index = block_number.
    assert(
        check_membership(
            block_header.hash(),
            MembershipWitness {
                leaf_index: block_header.block_number() as Field,
                sibling_path: block_header_archive_sibling_path,
            },
            frozen_archive_root,
        ),
        "block header is not in the archive",
    );

    // 1b. The block header is THE freeze block. Without this pin, a prover could anchor at an
    //     earlier block whose `l1_to_l2_message_tree.next_available_leaf_index` is smaller,
    //     trivially satisfying the boundary check in step 3 and refunding deposits that did
    //     reach a proven L2 block. The L1 portal supplies `freeze_block_number` from the
    //     `$freezeBlockNumber` captured at freeze time.
    assert(
        block_header.block_number() as Field == freeze_block_number,
        "block header is not the freeze block",
    );

    let next_available_leaf_index =
        block_header.state.l1_to_l2_message_tree.next_available_leaf_index;

    // 2. Recompute the L1->L2 deposit message exactly as `TEEPortal.sol::deposit` did and assert
    //    it matches the public-input `message_hash`. Any tampering with `message_secret`,
    //    `l2_recipient`, `l1_portal`, `chain_id`, `amount`, or `message_leaf_index` flips the
    //    recomputed hash and breaks this equality.
    let content_hash =
        get_claim_content_hash(message_secret, l2_recipient, l1_portal, chain_id, amount);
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

    // 3. `message_leaf_index >= next_available_leaf_index_at_freeze` proves the rollup's
    //    append-only L1->L2 message tree never absorbed this deposit before freezing. Equality
    //    counts as "unprocessed" (the leaf at exactly that index is also not yet populated).
    //    Cast both to u64 - the L1->L2 message tree is bounded to height 64 by
    //    `insert_subtree_root_to_snapshot`, so the indices comfortably fit. The pinning
    //    assertion above guarantees `next_available_leaf_index` is the freeze block's value,
    //    and the L1 inbox formula `(checkpointNumber - INITIAL_CHECKPOINT_NUMBER) * SIZE + j`
    //    keeps `message_leaf_index` in the same u64 range.
    let next_available = next_available_leaf_index as u64;
    let message_index = message_leaf_index as u64;
    assert(
        message_index >= next_available,
        "message leaf index is below the freeze block's l1_to_l2_message_tree next available leaf index",
    );
}
