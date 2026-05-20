// Pure Noir circuit used by the L1 portal once it has entered escape mode and pinned an archive root.
// It proves, against that archive root, that a single L1->L2 deposit message is on chain but has not yet
// been consumed by the L2 token contract, so the locked L1 funds can be refunded without ever crossing L2.
//
// Concretely, for one (`message_secret`, `l2_recipient`, `amount`, `message_leaf_index`) tuple:
//
//   1. The supplied block header is anchored to `archive_root`.
//   2. Recomputing the deposit's `recipient_hash`, `content_hash`, and full L1->L2 message hash matches a
//      leaf in `block.state.l1_to_l2_message_tree` at `message_leaf_index`. This pins the prover to the
//      exact (l2_recipient, amount, message_secret) the L1 portal sealed at deposit time - picking any
//      other tuple flips the recomputed message hash and breaks the membership check.
//   3. The siloed nullifier the L2 contract would emit if it ran `consume_l1_to_l2_message` for this
//      message is NOT yet present in `block.state.partial.nullifier_tree`. Once it appears (i.e. the
//      deposit has been claimed on L2), this proof can no longer be minted.
//
// One message per proof. Public-input layout (mirrors `TEEPortal.withdrawUnclaimedDeposit`):
//   `[chain_id, rollup_version, contract_address, archive_root, amount, l1_recipient, siloed_nullifier]`.
//
// `chain_id`, `rollup_version`, and `contract_address` bind the proof + TEE-signed digest to a specific
// (chain, rollup, L2 contract). The portal recovers from cross-portal replay implicitly: by construction
// each L1 portal pairs 1-to-1 with one L2 contract, so binding `contract_address` is enough - the TEE's
// signing routine independently uses its bound `bridgeContext.l1_portal` when recomputing the expected
// `siloed_nullifier`, so a signature carries the right L1 portal binding via that path.
//
// The trailing `siloed_nullifier` slot is the circuit's return value: the L1 portal stores it in
// `$isForcedExitNullifierSpent` (shared with the L2-note forced-exit map - same "amount has now escaped"
// semantic) so the same deposit can never be refunded twice.

use asserted_token_lib::content_hash::{CONSTANT_SECRET, get_claim_content_hash};
use aztec::{
    hash::{compute_l1_to_l2_message_hash, compute_l1_to_l2_message_nullifier, compute_secret_hash},
    protocol::{
        abis::{block_header::BlockHeader, nullifier_leaf_preimage::NullifierLeafPreimage},
        address::{AztecAddress, EthAddress},
        constants::{ARCHIVE_HEIGHT, L1_TO_L2_MSG_TREE_HEIGHT, NULLIFIER_TREE_HEIGHT},
        hash::compute_siloed_nullifier,
        merkle_tree::{check_membership, check_non_membership, MembershipWitness},
        traits::{Hash, ToField},
    },
};

fn main(
    // ===== Public inputs =====
    // Order must match the layout `TEEPortal.withdrawUnclaimedDeposit` builds:
    // `[chain_id, rollup_version, contract_address, archive_root, amount, l1_recipient, siloed_nullifier]`.
    chain_id: pub Field,
    rollup_version: pub Field,
    contract_address: pub AztecAddress,
    archive_root: pub Field,
    amount: pub u128,
    l1_recipient: pub EthAddress,
    // ===== Private inputs =====
    // Block header anchored to `archive_root`. Carries the L1->L2 message tree root we verify inclusion
    // against and the nullifier tree root we verify non-inclusion against.
    block_header: BlockHeader,
    block_header_archive_sibling_path: [Field; ARCHIVE_HEIGHT],
    // L1 portal that originated the deposit. Private - bound implicitly via the L1->L2 message hash
    // membership check (lying about `l1_portal` changes the recomputed message hash, so the witness
    // fails to validate against any inbox leaf actually issued by a *different* portal).
    l1_portal: EthAddress,
    // The original deposit's stealth-recipient inputs. Together with `l1_portal` + `chain_id` they must
    // re-derive the exact `recipient_hash` the L1 portal hashed at deposit time.
    message_secret: Field,
    l2_recipient: AztecAddress,
    // Inbox leaf index for the deposit message.
    message_leaf_index: Field,
    // Sibling path proving inclusion of the message in `block.state.l1_to_l2_message_tree`.
    message_membership_sibling_path: [Field; L1_TO_L2_MSG_TREE_HEIGHT],
    // Low-leaf preimage + witness proving non-inclusion of the claim nullifier in `block.state.partial.nullifier_tree`.
    low_nullifier_preimage: NullifierLeafPreimage,
    low_nullifier_membership_witness: MembershipWitness<NULLIFIER_TREE_HEIGHT>,
) -> pub Field {
    // Bind `l1_recipient` into the public-input vector (the circuit doesn't otherwise constrain its
    // value - the L1 portal uses it as the refund target).
    let _bound_recipient = l1_recipient.to_field();

    // 1. Block header is in the pinned archive.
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

    let l1_to_l2_root = block_header.state.l1_to_l2_message_tree.root;
    let nullifier_tree_root = block_header.state.partial.nullifier_tree.root;

    // 2. Recompute the L1->L2 deposit message exactly as `TEEPortal.sol::deposit` did and prove it's in
    //    the inbox tree at `message_leaf_index`. The `recipient_hash` is the stealth tag the depositor
    //    passed on L1; any tampering with `message_secret`, `l2_recipient`, `l1_portal`, `chain_id`, or
    //    `amount` flips the recomputed message hash and breaks this check.
    let content_hash =
        get_claim_content_hash(message_secret, l2_recipient, l1_portal, chain_id, amount);
    let secret_hash = compute_secret_hash(CONSTANT_SECRET);
    let message_hash = compute_l1_to_l2_message_hash(
        l1_portal,
        chain_id,
        contract_address,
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

    // 3. The siloed nullifier the L2 contract would emit if `claim()` ever consumed this deposit.
    //    `compute_l1_to_l2_message_nullifier` returns the inner nullifier; the protocol kernel silos it
    //    under the contract address before insertion into the nullifier tree, so we mirror that here.
    let inner_nullifier = compute_l1_to_l2_message_nullifier(message_hash, CONSTANT_SECRET);
    let siloed_nullifier = compute_siloed_nullifier(contract_address, inner_nullifier);

    // Empty preimages pad nullifier batches and would trivially satisfy the low-leaf check, so the prover
    // must supply a real low-leaf for this active claim.
    assert(!low_nullifier_preimage.is_empty(), "low nullifier preimage is empty");
    let (nullifier_not_in_tree, _, _) = check_non_membership(
        siloed_nullifier,
        low_nullifier_preimage,
        low_nullifier_membership_witness,
        nullifier_tree_root,
    );
    assert(
        nullifier_not_in_tree,
        "deposit has already been claimed (nullifier exists in nullifier tree)",
    );

    siloed_nullifier
}
