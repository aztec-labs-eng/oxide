// Pure Noir circuit used by the L1 portal once it has entered escape mode and pinned an archive
// root + freeze block number. It proves, against the freeze block's state, that a single L1->L2
// deposit message has been posted to the L1 inbox but the rollup never absorbed it into its
// proven L1->L2 message tree before freezing, so the locked L1 funds can be refunded without
// ever crossing L2.
//
// Concretely, for one (`message_secret`, `l2_recipient`, `amount`, `message_leaf_index`) tuple:
//
//   1. The supplied block header IS the freeze block (its block_number equals the public-input
//      `freeze_block_number`) and its hash sits at that index in the pinned archive.
//   2. Recomputing the deposit's `recipient_hash`, `content_hash`, and full L1->L2 message hash
//      matches the public-input `message_hash`. This pins the prover to the exact
//      (l2_recipient, amount, message_secret, l1_portal) the L1 portal sealed at deposit time -
//      picking any other tuple flips the recomputed message hash and breaks the equality check.
//   3. `message_leaf_index` is beyond the freeze block's `l1_to_l2_message_tree.next_available_leaf_index`,
//      i.e. the rollup's append-only L2 message tree had not grown to that index by freeze time.
//      Combined with the L1-side check that the same `message_hash` sits at
//      `message_leaf_index mod SUBTREE_SIZE` in `INBOX.getRoot(checkpoint)` for a closed
//      checkpoint, this proves the deposit landed in the inbox but never made it to a proven
//      L2 block.
//
// Pinning the freeze block matters: the L2 message tree is append-only, so an early anchor
// (e.g. genesis) would carry `next_available_leaf_index = 0` and let any deposit satisfy the
// inequality trivially. The freeze-block-pin closes that hole. `frozen_message_escape_door`
// and `frozen_notes_escape_door` do not need this pin because their checks (message membership,
// nullifier non-membership) move forward in time - a later anchor only ever lets more proofs
// through, never fewer.
//
// One message per proof. Public-input layout (mirrors `TEEPortal.withdrawUnprocessedMessage`):
//   `[chain_id, rollup_version, contract_address, archive_root, amount, l1_recipient,
//    message_hash, message_leaf_index, freeze_block_number]`.
//
// `chain_id`, `rollup_version`, and `contract_address` bind the proof + TEE-signed digest to a
// specific (chain, rollup, L2 contract). The portal recovers from cross-portal replay
// implicitly: by construction each L1 portal pairs 1-to-1 with one L2 contract, so binding
// `contract_address` is enough - the TEE's signing routine independently uses its bound
// `bridgeContext.l1_portal` when recomputing the expected `message_hash`, so a signature
// carries the right L1 portal binding via that path.
//
// No nullifier is computed or returned: the deposit was never consumed on L2, so there is no
// L2 nullifier to silo. The L1 portal uses `message_hash` itself as the replay key in a
// dedicated `$isUnprocessedMessageRefunded` map (cryptographically disjoint from the siloed
// nullifiers `frozen_notes`/`frozen_message` write to `$isForcedExitNullifierSpent`).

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
    // Order must match the layout `TEEPortal.withdrawUnprocessedMessage` builds:
    // `[chain_id, rollup_version, contract_address, archive_root, amount, l1_recipient,
    //   message_hash, message_leaf_index, freeze_block_number]`.
    chain_id: pub Field,
    rollup_version: pub Field,
    contract_address: pub AztecAddress,
    archive_root: pub Field,
    amount: pub u128,
    l1_recipient: pub EthAddress,
    message_hash: pub Field,
    message_leaf_index: pub Field,
    freeze_block_number: pub Field,
    // ===== Private inputs =====
    // Block header anchored to `archive_root`. Pinned to the freeze block via the
    // `block_number == freeze_block_number` check below, so its
    // `state.l1_to_l2_message_tree.next_available_leaf_index` is the maximum reachable under
    // `archive_root`.
    block_header: BlockHeader,
    block_header_archive_sibling_path: [Field; ARCHIVE_HEIGHT],
    // L1 portal that originated the deposit. Private - bound implicitly via the recomputed
    // `message_hash` matching the public input (lying about `l1_portal` flips the recomputed
    // hash). The L1 portal independently verifies the same `message_hash` is in the L1 inbox
    // subtree at `message_leaf_index mod SUBTREE_SIZE`, which can only be true for the deposit
    // this portal sealed.
    l1_portal: EthAddress,
    // The original deposit's stealth-recipient inputs. Together with `l1_portal` + `chain_id`
    // they must re-derive the exact `recipient_hash` the L1 portal hashed at deposit time.
    message_secret: Field,
    l2_recipient: AztecAddress,
) -> pub () {
    // Bind `l1_recipient` into the public-input vector (the circuit doesn't otherwise constrain
    // its value - the L1 portal uses it as the refund target).
    let _bound_recipient = l1_recipient.to_field();

    // 1a. Block header is in the pinned archive at index = block_number.
    assert(
        check_membership(
            block_header.hash(),
            MembershipWitness {
                leaf_index: block_header.block_number() as Field,
                sibling_path: block_header_archive_sibling_path,
            },
            archive_root,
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
