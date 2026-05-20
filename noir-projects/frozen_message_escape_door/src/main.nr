// Pure Noir circuit used by the L1 portal once it has entered escape mode and pinned an archive root.
// It proves, against that archive root, that a single L1->L2 deposit message is on chain but has not yet
// been consumed by the L2 token contract, so the locked L1 funds can be refunded without ever crossing L2.
//
// Concretely, for one (`message_secret`, `l2_recipient`, `amount`, `message_leaf_index`) tuple:
//
//   1. The supplied block header is anchored to `frozen_archive_root`.
//   2. Recomputing the deposit's `recipient_hash`, `content_hash`, and full L1->L2 message hash matches a
//      leaf in `block.state.l1_to_l2_message_tree` at `message_leaf_index`. This pins the prover to the
//      exact (l2_recipient, amount, message_secret) the L1 portal sealed at deposit time - picking any
//      other tuple flips the recomputed message hash and breaks the membership check.
//   3. The siloed nullifier the L2 contract would emit if it ran `consume_l1_to_l2_message` for this
//      message is NOT yet present in `block.state.partial.nullifier_tree`. Once it appears (i.e. the
//      deposit has been claimed on L2), this proof can no longer be minted.
//   4. The `l2_recipient` address preimage (`PublicKeys` + `PartialAddress`) hashes to `l2_recipient`,
//      and a Grumpkin-Schnorr-Poseidon2 signature under that preimage's `tpk_m` authorizes the per-message
//      digest `poseidon2([message_hash, l1_recipient], DOM_SEP__FROZEN_MESSAGE_AUTH)`. Acts as a second
//      authorization factor: knowledge of the deposit transcript alone is no longer sufficient to mint a
//      refund proof - the prover must also hold the `l2_recipient`'s master tagging secret key `tsk_m`.
//
// One message per proof. Public-input layout (mirrors `TEEPortal.withdrawFrozenMessage`):
//   `[chain_id, rollup_version, contract_address, frozen_archive_root, amount, l1_recipient, siloed_nullifier]`.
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
        merkle_tree::{check_membership, check_non_membership, MembershipWitness},
        public_keys::PublicKeys,
        traits::{Hash, ToField},
    },
};

// Domain separator for the per-message authorization signature under `tpk_m`.
// Hand-picked 32-bit value distinct from every upstream `DOM_SEP__*` in `aztec::protocol::constants` and from
// `DOM_SEP__FORCED_EXIT_AUTH` in `frozen_notes_escape_door`, so a signature minted for one escape route cannot
// be replayed in the other and so this scheme's challenge digest cannot be confused with any other Poseidon2
// hash the protocol computes.
pub global DOM_SEP__FROZEN_MESSAGE_AUTH: u32 = 0xF302E55A;

fn main(
    // ===== Public inputs =====
    // Order must match the layout `TEEPortal.withdrawFrozenMessage` builds:
    // `[chain_id, rollup_version, contract_address, frozen_archive_root, amount, l1_recipient, siloed_nullifier]`.
    chain_id: pub Field,
    rollup_version: pub Field,
    contract_address: pub AztecAddress,
    // Archive root the L1 portal pinned at freeze time. The prover never gets to choose this value:
    // `TEEPortal.withdrawFrozenMessage` populates this public input directly from its `$freezeArchive`
    // storage slot (written once inside `freeze()` from `ROLLUP.archiveAt(...)`), so the verifier
    // rejects any proof whose public input does not match the on-chain frozen archive.
    frozen_archive_root: pub Field,
    amount: pub u128,
    l1_recipient: pub EthAddress,
    // ===== Private inputs =====
    // Block header anchored to `frozen_archive_root`. Carries the L1->L2 message tree root we verify
    // inclusion against and the nullifier tree root we verify non-inclusion against.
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
    // `l2_recipient`'s address preimage. Together `(public_keys, partial_address)` hash to `l2_recipient`,
    // fixing which `tpk_m` is valid for the second-factor signature.
    l2_recipient_public_keys: PublicKeys,
    l2_recipient_partial_address: PartialAddress,
    // Inbox leaf index for the deposit message.
    message_leaf_index: Field,
    // Sibling path proving inclusion of the message in `block.state.l1_to_l2_message_tree`.
    message_membership_sibling_path: [Field; L1_TO_L2_MSG_TREE_HEIGHT],
    // Low-leaf preimage + witness proving non-inclusion of the claim nullifier in `block.state.partial.nullifier_tree`.
    low_nullifier_preimage: NullifierLeafPreimage,
    low_nullifier_membership_witness: MembershipWitness<NULLIFIER_TREE_HEIGHT>,
    // Grumpkin-Schnorr-Poseidon2 signature over `auth_message = poseidon2([message_hash, l1_recipient],
    // DOM_SEP__FROZEN_MESSAGE_AUTH)` under `l2_recipient_public_keys.tpk_m`. Second authorization factor:
    // without `tsk_m`, knowledge of the deposit's `(message_secret, l2_recipient, amount, message_leaf_index)`
    // transcript alone is no longer sufficient to mint a refund proof.
    signature: (EmbeddedCurveScalar, EmbeddedCurveScalar),
) -> pub Field {
    // 1. We need to prove that the provided block header is the latest block in the frozen archive for the message
    //    nullifier non-inclusion proof performed in step 5 to be legitimate. We achieve this by:
    //      i.  proving the block header is a leaf in the frozen archive,
    //      ii. proving there is zero leaf at that same index in `block_header.last_archive` using the same sibling
    //          path as in point i.
    //
    // Note: If we didn't constrain the block header to be the last header in the archive an attacker could double
    // spend the message by claiming the message before the rollup got frozen and then once again withdrawing with this
    // circuit by choosing an older block header that did not contain the message nullifier.
    let archive_witness = MembershipWitness {
        leaf_index: block_header.block_number() as Field,
        sibling_path: block_header_archive_sibling_path,
    };
    assert(
        check_membership(block_header.hash(), archive_witness, frozen_archive_root),
        "block header is not in the archive",
    );
    assert(
        check_membership(0, archive_witness, block_header.last_archive.root),
        "block_header is not the latest block in the frozen archive",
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

    // 3. Bind `l2_recipient` to its address preimage
    let derived_recipient =
        AztecAddress::compute(l2_recipient_public_keys, l2_recipient_partial_address);
    assert_eq(l2_recipient, derived_recipient, "public keys do not match l2_recipient");

    // 4. Verify l2 recipient correctly signed the auth message with its own tsk_m
    // -> we've already constrained above that l2_recipient was part of l1_l2_message and that the tagging public key
    // is part of l2 recipient address preimage
    let auth_message = poseidon2_hash_with_separator(
        [message_hash, l1_recipient.to_field()],
        DOM_SEP__FROZEN_MESSAGE_AUTH,
    );
    let tag_pk: EmbeddedCurvePoint = l2_recipient_public_keys.tpk_m.inner.to_embedded();
    assert_valid_signature(tag_pk, signature, auth_message);

    // 5. Now we constrain that the l1_l2_message was never claimed by proving the corresponding nullifier does not
    // exist in the nullifier tree in the latest block header of archive.
    let inner_nullifier = compute_l1_to_l2_message_nullifier(message_hash, CONSTANT_SECRET);
    let siloed_nullifier = compute_siloed_nullifier(contract_address, inner_nullifier);

    // Empty preimages pad nullifier batches and would trivially satisfy the low-leaf check, so the prover must supply
    // a real low-leaf for this active claim.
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

#[test]
fn ts_signature_verifies() {
    // Pinned regression vector: a signature produced by `signFrozenMessageExitAuth` (see
    // `yarn-project/oxide-client/src/escape_door_signature.ts`) for a fixed deterministic input
    // (captured in `escape_door_signature.test.ts`). If this test fails, the TS signer and this
    // Noir lib disagree on the challenge construction or the DST constant.
    let pk = EmbeddedCurvePoint {
        x: 0x1e80aee3834e1297b47c859a4a26339b5c7c4c4096342b360e2b7ba402d1873e,
        y: 0x0e3faf018f2e20f0811785d35bd8491f32e42833ede83ca1a5f3e1975ce7e25e,
    };
    let sig_s = EmbeddedCurveScalar::new(
        0x10e4130e2a1d3a08b40788bcca8eb9ad,
        0x1430a727750dcc0caf0c68136b724f2e,
    );
    let sig_e = EmbeddedCurveScalar::new(
        0x743e11a2690147cc5b431d4b012d5489,
        0x095028cafab6c75416524d4e30bdc00b,
    );
    let auth_message: Field = 0x04b5dc95a45b664b384172bfdf07d2abe57a6f5cc06fa8e1b75416f3e011024f;
    assert_valid_signature(pk, (sig_s, sig_e), auth_message);
}
