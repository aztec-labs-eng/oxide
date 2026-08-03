use super::{
    asserted_note::AssertedNote,
    da::{
        extract_metadata_da_component, extract_tee_notes_da_component,
        extract_tee_required_nullifiers_da_component,
        extract_tee_withdrawal_message_hashes_da_component, TEEMetadata,
    },
    k1_verify::Signature,
    utils::is_block_in_archive,
};
use aztec::{
    context::UtilityContext,
    note::note_interface::NoteHash,
    protocol::{
        address::AztecAddress,
        blob_data::TxEffect,
        constants::{MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX},
        hash::{
            compute_note_hash_nonce, compute_siloed_note_hash, compute_unique_note_hash,
            poseidon2_hash,
        },
        traits::{Deserialize, Hash, Serialize},
    },
    state_vars::{Map, PublicMutable, StateVariable},
};

use oxide_lib::constants::{APPROVED_SIGNERS_STORAGE_SLOT, TEE_SIG_DOMAIN_NOTE};

// BoundedVec, not a padded array: its serialization appends the element count, so the signature binds how many
// elements the TEE attested and not just their backing storage.
#[derive(Deserialize, Eq, Serialize)]
struct TeeSignedData {
    domain: u8,
    anchor_block_hash: Field,
    token_address: AztecAddress,
    signed_commitment: Field,
    required_nullifiers: BoundedVec<Field, MAX_NULLIFIERS_PER_TX>,
    tee_notes: BoundedVec<Field, MAX_NOTE_HASHES_PER_TX>,
    withdrawal_message_hashes: BoundedVec<Field, MAX_L2_TO_L1_MSGS_PER_TX>,
}

struct DAComponents {
    tee_notes: BoundedVec<Field, MAX_NOTE_HASHES_PER_TX>,
    required_nullifiers: BoundedVec<Field, MAX_NULLIFIERS_PER_TX>,
    withdrawal_message_hashes: BoundedVec<Field, MAX_L2_TO_L1_MSGS_PER_TX>,
    metadata: TEEMetadata,
}

impl DAComponents {
    unconstrained fn from_effect(
        effect: TxEffect,
        contract_address: AztecAddress,
    ) -> Option<DAComponents> {
        let tee_notes = extract_tee_notes_da_component(effect, contract_address);
        let metadata = extract_metadata_da_component(effect, contract_address);
        let required_nullifiers =
            extract_tee_required_nullifiers_da_component(effect, contract_address);
        let withdrawal_message_hashes =
            extract_tee_withdrawal_message_hashes_da_component(effect, contract_address);

        if metadata.is_none() {
            Option::none()
        } else {
            Option::some(
                DAComponents {
                    tee_notes,
                    metadata: metadata.unwrap_unchecked(),
                    required_nullifiers,
                    withdrawal_message_hashes,
                },
            )
        }
    }
}

fn validate_signature(
    signature: Signature,
    domain: u8,
    contract_address: AztecAddress,
    signed_commitment: Field,
    da_components: DAComponents,
) -> bool {
    let signed_data = TeeSignedData {
        domain,
        anchor_block_hash: da_components.metadata.anchor_block_hash,
        token_address: contract_address,
        signed_commitment,
        required_nullifiers: da_components.required_nullifiers,
        tee_notes: da_components.tee_notes,
        withdrawal_message_hashes: da_components.withdrawal_message_hashes,
    };

    aztec::protocol::logging::debug_log("Validating signature");

    aztec::protocol::logging::debug_log_format(
        "Public key x: {0}, {1}",
        [da_components.metadata.pub_key_x_hi, da_components.metadata.pub_key_x_lo],
    );
    aztec::protocol::logging::debug_log_format(
        "Public key y: {0}, {1}",
        [da_components.metadata.pub_key_y_hi, da_components.metadata.pub_key_y_lo],
    );
    aztec::protocol::logging::debug_log_format("Signature: {}", signature.serialize());
    aztec::protocol::logging::debug_log_format("Signed data: {}", signed_data.serialize());

    // Poseidon2-hash the serialized TeeSignedData and verify the ECDSA-secp256k1 signature over
    // the resulting field with the registered public key.
    let msg_hash = poseidon2_hash(signed_data.serialize());
    crate::k1_verify::safe_verify_signature(
        [da_components.metadata.pub_key_x_hi as u128, da_components.metadata.pub_key_x_lo as u128],
        [da_components.metadata.pub_key_y_hi as u128, da_components.metadata.pub_key_y_lo as u128],
        signature,
        msg_hash,
    )
}

fn fetch_unique_note_hash(siloed_note_hash: Field, effect: TxEffect) -> Option<Field> {
    let first_nullifier_in_tx = effect.nullifiers[0];
    let mut matching_count = 0;
    let mut unique_note_hash = 0;

    for i in 0..MAX_NOTE_HASHES_PER_TX {
        let nonce_for_i = compute_note_hash_nonce(first_nullifier_in_tx, i);
        let unique_note_hash_for_i = compute_unique_note_hash(nonce_for_i, siloed_note_hash);
        if effect.note_hashes[i] == unique_note_hash_for_i {
            matching_count += 1;
            unique_note_hash = unique_note_hash_for_i;
        }
    }
    // The siloed note hash must be used exactly once in the transaction.
    if matching_count == 1 {
        Option::some(unique_note_hash)
    } else {
        Option::none()
    }
}

fn validate_siloed_vs_unique_note_hash(siloed_note_hash: Field, effect: TxEffect) -> bool {
    let first_nullifier_in_tx = effect.nullifiers[0];
    let mut matching_count = 0;
    for i in 0..MAX_NOTE_HASHES_PER_TX {
        let nonce_for_i = compute_note_hash_nonce(first_nullifier_in_tx, i);
        let unique_note_hash_for_i = compute_unique_note_hash(nonce_for_i, siloed_note_hash);
        if effect.note_hashes[i] == unique_note_hash_for_i {
            matching_count += 1;
        }
    }
    // The siloed note hash must be used exactly once in the transaction.
    matching_count == 1
}

fn validate_required_nullifiers(
    required_nullifiers: BoundedVec<Field, MAX_NULLIFIERS_PER_TX>,
    effect: TxEffect,
) -> bool {
    let mut valid = true;
    for i in 0..required_nullifiers.len() {
        let required_nullifier = required_nullifiers.get_unchecked(i);
        valid = valid & (count_appearances_in_array(effect.nullifiers, required_nullifier) == 1);
    }
    valid
}

fn validate_siloed_note_hash_in_tee_notes<let N: u32>(
    siloed_note_hash: Field,
    tee_notes: [Field; N],
) -> bool {
    count_appearances_in_array(tee_notes, siloed_note_hash) == 1
}

// Mirrors validateWithdrawalMessageHashesInL2ToL1Msgs in yarn-project/end-to-end/src/tee/signer.ts.
// We do the whole TEE dance because we can't fully trust the outbox - it inherits trust from
// circuits that may be buggy. So independently verify that every withdrawal the TEE attested in the
// creation preimage actually shows up as an L2->L1 message in the creation tx's effects.
fn validate_withdrawal_message_hashes_in_l2_to_l1_msgs<let N: u32>(
    withdrawal_message_hashes: BoundedVec<Field, N>,
    effect: TxEffect,
) -> bool {
    let mut valid = true;
    for i in 0..withdrawal_message_hashes.len() {
        let withdrawal_message_hash = withdrawal_message_hashes.get_unchecked(i);
        valid = valid
            & (count_appearances_in_array(effect.l2_to_l1_msgs, withdrawal_message_hash) == 1);
    }
    valid
}

unconstrained fn validate_signer_registration(metadata: TEEMetadata) -> bool {
    let util_ctx = UtilityContext::new();
    let approved_signers: Map<Field, PublicMutable<bool, UtilityContext>, UtilityContext> =
        Map::new(util_ctx, APPROVED_SIGNERS_STORAGE_SLOT);
    let signer_key = poseidon2_hash([
        metadata.pub_key_x_hi,
        metadata.pub_key_x_lo,
        metadata.pub_key_y_hi,
        metadata.pub_key_y_lo,
    ]);
    approved_signers.at(signer_key).read()
}

unconstrained fn validate_anchor_block_hash_in_the_past(metadata: TEEMetadata) -> bool {
    let pxe_head_header = UtilityContext::new().block_header();
    // Accept the PXE head as well: its archive only contains strictly earlier blocks.
    (pxe_head_header.hash() == metadata.anchor_block_hash)
        | is_block_in_archive(pxe_head_header, metadata.anchor_block_hash)
}

// Returns the unique note hash if valid.
pub unconstrained fn validate_note(
    note: AssertedNote,
    contract_address: AztecAddress,
    storage_slot: Field,
    owner: AztecAddress,
    tx_hash: Field,
) -> Option<Field> {
    let inner_note_hash = note.compute_note_hash(owner, storage_slot, note.randomness);
    let siloed_note_hash = compute_siloed_note_hash(contract_address, inner_note_hash);

    let maybe_effect = aztec::oracle::message_processing::get_tx_effect(tx_hash);
    if maybe_effect.is_none() {
        Option::none()
    } else {
        let effect = maybe_effect.unwrap();
        aztec::protocol::logging::debug_log_format(
            "Fetched tx effect for {0}: revert_code={1}, fee={2}, first_nullifier={3}, randomness={4}",
            [
                effect.tx_hash,
                effect.revert_code as Field,
                effect.transaction_fee,
                effect.nullifiers[0],
                note.randomness,
            ],
        );

        let da_components = DAComponents::from_effect(effect, contract_address);

        // ugly indentation because we don't have early returns ):
        if da_components.is_none() {
            Option::none()
        } else {
            let da_components = da_components.unwrap_unchecked();

            // Validate everything but the signature
            let valid_conditions = validate_siloed_vs_unique_note_hash(siloed_note_hash, effect)
                & validate_required_nullifiers(da_components.required_nullifiers, effect)
                & validate_siloed_note_hash_in_tee_notes(
                    siloed_note_hash,
                    da_components.tee_notes.storage(),
                )
                & validate_withdrawal_message_hashes_in_l2_to_l1_msgs(
                    da_components.withdrawal_message_hashes,
                    effect,
                )
                & validate_signer_registration(da_components.metadata)
                & validate_anchor_block_hash_in_the_past(da_components.metadata);

            if valid_conditions {
                // Now validate the signature. We do this last because the signature verification can panic if the public key is
                // not on the curve. However we have validated before that the public key has been registered, so validated on l1
                // to be on the curve.
                if validate_signature(
                    note.signature,
                    TEE_SIG_DOMAIN_NOTE,
                    contract_address,
                    siloed_note_hash,
                    da_components,
                ) {
                    fetch_unique_note_hash(siloed_note_hash, effect)
                } else {
                    Option::none()
                }
            } else {
                Option::none()
            }
        }
    }
}

fn count_appearances_in_array<T: Eq, let N: u32>(array: [T; N], value: T) -> u32 {
    let mut count = 0;
    for i in 0..N {
        if array[i] == value {
            count += 1;
        }
    }
    count
}

// Pins the signed field layout against the TeeSignedData test in yarn-project/oxide-lib/src/types.test.ts. The enclave
// and this contract build the preimage independently, so silent drift between them would invalidate every signature.
#[test]
fn tee_signed_data_layout_matches_enclave() {
    let signed_data = TeeSignedData {
        domain: TEE_SIG_DOMAIN_NOTE,
        anchor_block_hash: 7,
        token_address: AztecAddress::zero(),
        signed_commitment: 9,
        required_nullifiers: BoundedVec::from_array([11, 12]),
        tee_notes: BoundedVec::from_array([13]),
        withdrawal_message_hashes: BoundedVec::from_array([14, 15, 16]),
    };
    assert_eq(signed_data.serialize().len(), 143);
    assert_eq(
        poseidon2_hash(signed_data.serialize()),
        0x163efaf3521b73b9d3819873e2a430d4a30bd338df475027cbea2c8afc75bd8e,
    );
}
