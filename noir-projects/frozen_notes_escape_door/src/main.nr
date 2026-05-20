// Pure Noir circuit used by the L1 portal once it has entered escape mode and pinned an archive root.
// It proves, against that archive root, that:
//
//   1. The supplied block header is anchored to `archive_root`.
//   2. For each active input note, the supplied master nullifier hiding key is the one bound to that note's owner,
//      so the siloed nullifier the circuit computes is exactly the one the contract would emit.
//   3. None of those siloed nullifiers are in the nullifier tree.
//   4. The active AssertedNotes exist in the note hash tree, and their amounts sum to the public `amount` the L1
//      will pay out.
//
// Notes in a single proof may be owned by different addresses; per-note owner-binding material lives on `InputNote`.
//
// Public-input layout (matches `TEEPortal.withdrawFrozenNotes`):
//   `[chain_id, rollup_version, contract_address, archive_root, amount, l1_recipient,
//     n_0, ..., n_{FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT-1}]`.
// `chain_id`, `rollup_version`, and `contract_address` are all public so the L1 portal can bind both the proof
// and the TEE-signed digest to a specific (chain, rollup, L2 contract) tuple; without them a proof or signature
// could be replayed against a different chain, a different rollup, or another portal with the same frozen archive.
//
// The trailing `n_*` slots are siloed nullifiers (the circuit's return value). Padding slots emit 0; the L1 portal
// receives the real nullifiers as a variable-length array and zero-pads up to `FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT`.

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
    traits::{Hash, ToField},
};

// Domain separator for the per-note authorization message that gets signed under `tpk_m`.
// Hand-picked 32-bit value distinct from every upstream `DOM_SEP__*` in `aztec::protocol::constants`; chosen so this
// scheme's challenge digest cannot be confused with any other Poseidon2 hash the protocol computes.
pub global DOM_SEP__FORCED_EXIT_AUTH: u32 = 0xF0E1AC72;

// Maximum number of notes that can be escaped in a single proof. Must match `FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT` in the
// L1 portal. Slots beyond the prover's actual note count carry `amount: 0` and emit a zero siloed nullifier, which
// the L1 portal treats as padding.
global FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT: u32 = 10;

// One asserted note to spend, plus the data to prove its membership and its nullifier's non-membership.
//
// `amount == 0` marks the slot as padding: per-note checks are skipped, the slot contributes nothing to `sum`,
// and the slot emits a zero siloed nullifier (which the L1 portal treats as padding).
pub struct InputNote {
    pub amount: u128,
    pub randomness: Field,
    // Note nonce assigned by the protocol when the note was inserted.
    pub note_nonce: Field,
    // Note hash tree membership witness for the unique note hash.
    pub note_membership_witness: MembershipWitness<NOTE_HASH_TREE_HEIGHT>,
    // Data to prove the nullifier's non-membership: its low-leaf preimage and membership witness.
    pub low_nullifier_preimage: NullifierLeafPreimage,
    pub low_nullifier_membership_witness: MembershipWitness<NULLIFIER_TREE_HEIGHT>,
    // Owner of this specific note. Notes in a single proof may have different owners.
    pub owner: AztecAddress,
    // Owner's master public keys and partial address. Together they hash to `owner`, fixing which `npk_m`
    // (and therefore which `nhk_m`) is valid for this note.
    pub public_keys: PublicKeys,
    pub partial_address: PartialAddress,
    // Owner's master nullifier hiding key. The circuit derives this note's `nhk_app` from it rather than
    // taking `nhk_app` directly, so the prover cannot pick a different secret to compute a different
    // nullifier for the same note. Bound to `owner` via `public_keys` and `partial_address`.
    pub nhk_m: Scalar,
    // Grumpkin-Schnorr-Poseidon2 signature over `auth_message = poseidon2([unique_note_hash, l1_recipient],
    // DOM_SEP__FORCED_EXIT_AUTH)` under the owner's master tagging public key (`public_keys.tpk_m`). Acts as a second
    // authorization factor alongside `nhk_m`: a leak of just one of the two master keys is no longer sufficient to
    // escape a note. Verified inside the `is_active` gate (the schnorr library's `assert_valid_signature` panics on
    // zero scalars, so padding slots, which carry zeros, must be skipped).
    pub signature: (EmbeddedCurveScalar, EmbeddedCurveScalar),
}

fn main(
    // ===== Public inputs =====
    // Order must match the layout `TEEPortal.withdrawFrozenNotes` builds:
    // `[chain_id, rollup_version, contract_address, archive_root, amount, l1_recipient,
    //   n_0..n_{FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT-1}]`.
    // L1 chain id the portal lives on. Public so a proof or signature minted for one chain can't be replayed
    // against a portal on another chain. The circuit doesn't otherwise constrain its value.
    chain_id: pub Field,
    // Aztec rollup version the portal is paired with. Public so a proof or signature can't be replayed against
    // a portal paired with a different rollup version on the same chain.
    rollup_version: pub Field,
    // The L2 contract whose funds are being escaped. Public so the L1 portal can bind the proof and the
    // TEE-signed digest to a specific L2 contract, blocking cross-contract proof/signature replay. Used inside
    // the circuit for note-hash and nullifier siloing.
    contract_address: pub AztecAddress,
    // The archive root the L1 portal pinned when escape mode was enabled.
    archive_root: pub Field,
    // Total amount to withdraw; must equal the sum of all active input note amounts.
    amount: pub u128,
    // The L1 address the portal will pay. Bound to the proof so a third party cannot redirect a stolen proof.
    l1_recipient: pub EthAddress,
    // ===== Private inputs =====
    // Block header anchored to `archive_root`. Carries the note hash and nullifier tree roots we verify against.
    // Shared by all notes.
    block_header: BlockHeader,
    block_header_archive_sibling_path: [Field; ARCHIVE_HEIGHT],
    // Notes to spend. Each note carries its own owner + owner-binding material (see `InputNote`), so a single
    // proof can escape notes belonging to different owners.
    notes: [InputNote; FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT],
) -> pub [Field; FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT] {
    // `pub` parameters are bound to the proof's public-input vector regardless of whether they're used in
    // constraints; these binds suppress the unused warnings. `chain_id` and `rollup_version` are only there
    // so the L1 portal's publicInputs digest covers them.
    let _bound_chain_id = chain_id;
    let _bound_rollup_version = rollup_version;

    // 1. We need to prove that the provided block header is the latest block in the frozen archive for the note
    //    nullifier non-inclusion proof performed below to be legitimate. We achieve this by:
    //      i.  proving the block header is a leaf in the frozen archive,
    //      ii. proving there is zero leaf at that same index in `block_header.last_archive` using the same sibling
    //          path as in point i.
    //
    // Note: If we didn't constrain the block header to be the last header in the archive an attacker could double
    // spend the note by spending the note before the rollup got frozen and then once again withdrawing with this
    // circuit by choosing an older block header that did not contain the note nullifier.
    let archive_witness = MembershipWitness {
        leaf_index: block_header.block_number() as Field,
        sibling_path: block_header_archive_sibling_path,
    };
    assert(
        check_membership(block_header.hash(), archive_witness, archive_root),
        "block header is not in the archive",
    );
    assert(
        check_membership(0, archive_witness, block_header.last_archive.root),
        "block_header is not the latest block in the frozen archive",
    );

    let note_hash_tree_root = block_header.state.partial.note_hash_tree.root;
    let nullifier_tree_root = block_header.state.partial.nullifier_tree.root;

    let mut siloed_nullifiers: [Field; FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT] =
        [0; FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT];
    let mut sum: u128 = 0;

    for i in 0..FROZEN_NOTES_ESCAPE_DOOR_NULLIFIER_COUNT {
        let n = notes[i];

        // Bind `n.nhk_m` to `n.owner` and derive this note's `nhk_app` from it.
        //  - `(n.public_keys, n.partial_address)` must hash to `n.owner`, which fixes which `npk_m` is valid (the
        //    contract's `get_public_keys` does the same check via the PXE oracle).
        //  - `n.nhk_m * G == n.public_keys.npk_m`, so `n.nhk_m` is the master nullifier hiding key of `n.owner`
        //    (mirrors the kernel's `validate_key_validation_request`).
        //  - `compute_app_siloed_secret_key` then yields the same `nhk_app` the contract obtains via
        //    `request_nhk_app`, so the prover has no degree of freedom in choosing this note's nullifier.
        let derived_owner = AztecAddress::compute(n.public_keys, n.partial_address);
        let derived_npk_m: Point = derive_public_key(n.nhk_m).into();
        let nhk_app =
            compute_app_siloed_secret_key(n.nhk_m, contract_address, DOM_SEP__NHK_M as Field);

        // Reconstruct the leaf the protocol inserted into the note hash tree. The inner hash
        // mirrors `AssertedNote::compute_note_hash` via `asserted_token_lib`; the protocol's
        // siloing + uniquification stages are then layered on top.
        let inner_note_hash =
            compute_inner_note_hash(n.amount, n.owner, BALANCES_STORAGE_SLOT, n.randomness);
        let siloed_note_hash = compute_siloed_note_hash(contract_address, inner_note_hash);
        let unique_note_hash = compute_unique_note_hash(n.note_nonce, siloed_note_hash);

        // Compute the siloed nullifier the contract would emit for this note. Inner formula
        // mirrors `AssertedNote::compute_nullifier` via `asserted_token_lib`; then siloed.
        let inner_nullifier = compute_inner_nullifier(unique_note_hash, nhk_app);
        let siloed_nullifier = compute_siloed_nullifier(contract_address, inner_nullifier);

        // Check that the note is present in the note hash tree.
        let note_in_tree = check_membership(
            unique_note_hash,
            n.note_membership_witness,
            note_hash_tree_root,
        );
        // Empty preimages pad nullifier batches and would trivially satisfy the low-leaf check, so the prover must
        // supply a real low-leaf for active notes.
        let low_leaf_present = !n.low_nullifier_preimage.is_empty();
        // Check that the nullifier is not in the nullifier tree.
        let (nullifier_not_in_tree, _, _) = check_non_membership(
            siloed_nullifier,
            n.low_nullifier_preimage,
            n.low_nullifier_membership_witness,
            nullifier_tree_root,
        );

        // Active notes (amount != 0) must satisfy all checks; padding bypasses them and contributes nothing.
        let is_active = n.amount != 0;
        if is_active {
            assert_eq(n.owner, derived_owner, "public keys do not match owner");
            assert_eq(
                derived_npk_m,
                n.public_keys.npk_m.inner,
                "nhk_m does not match owner's npk_m",
            );
            assert(note_in_tree, "note not present in note hash tree");
            assert(low_leaf_present, "low nullifier preimage is empty");
            assert(nullifier_not_in_tree, "nullifier already exists in nullifier tree");

            // Second authorization factor: a Grumpkin-Schnorr-Poseidon2 signature under `tpk_m` over a
            // digest binding the specific note (`unique_note_hash`, which bakes in amount, owner, randomness,
            // storage slot, note_nonce, and contract_address) and the destination (`l1_recipient`). Without
            // also holding `tsk_m`, a leak of `nhk_m` alone cannot produce a valid proof; with both keys
            // bound by the same address preimage, the proof retains its existing soundness.
            let auth_message = poseidon2_hash_with_separator(
                [unique_note_hash, l1_recipient.to_field()],
                DOM_SEP__FORCED_EXIT_AUTH,
            );
            let tag_pk: EmbeddedCurvePoint = n.public_keys.tpk_m.inner.to_embedded();
            assert_valid_signature(tag_pk, n.signature, auth_message);
        }

        // Active notes contribute their nullifier; padding notes emit 0 (matching the L1 padding layout L1 ignores).
        siloed_nullifiers[i] = if is_active { siloed_nullifier } else { 0 };

        // `sum` adds `n.amount` unconditionally because padding notes have amount 0 by definition.
        sum += n.amount;
    }

    // Check that the notes' amounts sum to the public amount the L1 will pay out.
    assert_eq(sum, amount, "amount does not match sum of notes");

    // Return the siloed nullifiers as public outputs.
    siloed_nullifiers
}

#[test]
fn ts_signature_verifies() {
    // Pinned regression vector: a signature produced by `signEscapeDoorAuth` (see
    // `yarn-project/oxide-client/src/escape_door_signature.ts`) for a fixed deterministic input
    // (captured in `escape_door_signature.test.ts`). If this test fails, the TS signer and this
    // Noir lib disagree on the challenge construction or the DST constant.
    let pk = EmbeddedCurvePoint {
        x: 0x1e80aee3834e1297b47c859a4a26339b5c7c4c4096342b360e2b7ba402d1873e,
        y: 0x0e3faf018f2e20f0811785d35bd8491f32e42833ede83ca1a5f3e1975ce7e25e,
    };
    let sig_s = EmbeddedCurveScalar::new(
        0x2ba573d5a8f748f125a55b9e78601f36,
        0x2ae12fec3bd6f6a283dcc88172d49dc0,
    );
    let sig_e = EmbeddedCurveScalar::new(
        0xa1b652c52a104f9ab64c7cb24b368684,
        0x01b64a2322421b495d63c34918c2b93f,
    );
    let auth_message: Field = 0x28e7dbbb7c0bfe8c6bf39bb9ab350ffb487ba618f826397e14591933a2d2d580;
    assert_valid_signature(pk, (sig_s, sig_e), auth_message);
}
