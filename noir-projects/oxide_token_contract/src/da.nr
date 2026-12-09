use super::utils::is_block_in_archive;
use aztec::{
    oracle::capsules,
    protocol::{
        abis::block_header::BlockHeader,
        address::AztecAddress,
        blob_data::TxEffect,
        constants::{
            MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX, PRIVATE_LOG_CIPHERTEXT_LEN,
        },
        hash::{compute_siloed_private_log_first_field, sha256_to_field},
        traits::{Deserialize, Hash, Serialize},
    },
    utils::array::subarray,
};
use lms::{LMOTS_TYPE, LMS_TYPE, PUBLIC_KEY_LENGTH, SIGNATURE_LENGTH};
use oxide_lib::constants::{
    TEE_METADATA_DA_TAG, TEE_NOTES_DA_TAG, TEE_REQUIRED_NULLIFIERS_DA_TAG, TEE_TX_SIGNATURE_DA_TAG,
    TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
};

global DA_COMPONENT_LOG_PAYLOAD_LENGTH: u32 = PRIVATE_LOG_CIPHERTEXT_LEN;
global MAX_NOTE_HASH_PRIVATE_LOGS: u32 =
    (MAX_NOTE_HASHES_PER_TX + DA_COMPONENT_LOG_PAYLOAD_LENGTH - 1) / DA_COMPONENT_LOG_PAYLOAD_LENGTH;
global MAX_NULLIFIER_PRIVATE_LOGS: u32 =
    (MAX_NULLIFIERS_PER_TX + DA_COMPONENT_LOG_PAYLOAD_LENGTH - 1) / DA_COMPONENT_LOG_PAYLOAD_LENGTH;
global MAX_WITHDRAWAL_MESSAGE_HASH_PRIVATE_LOGS: u32 =
    (MAX_L2_TO_L1_MSGS_PER_TX + DA_COMPONENT_LOG_PAYLOAD_LENGTH - 1) / DA_COMPONENT_LOG_PAYLOAD_LENGTH;

// The tx signature component holds the LMS signature bytes, 31 bytes in each field.
global TX_SIGNATURE_BYTES_PER_FIELD: u32 = 31;
pub global TX_SIGNATURE_FIELDS: u32 =
    (SIGNATURE_LENGTH + TX_SIGNATURE_BYTES_PER_FIELD - 1) / TX_SIGNATURE_BYTES_PER_FIELD;
global MAX_TX_SIGNATURE_PRIVATE_LOGS: u32 =
    (TX_SIGNATURE_FIELDS + DA_COMPONENT_LOG_PAYLOAD_LENGTH - 1) / DA_COMPONENT_LOG_PAYLOAD_LENGTH;

global TEE_NOTES_DA_COMPONENT_CAPSULE_KEY: Field = sha256_to_field("oxideTeeNotesCapsuleKey".as_bytes());

global TEE_REQUIRED_NULLIFIERS_DA_COMPONENT_CAPSULE_KEY: Field =
    sha256_to_field("oxideTeeRequiredNullifiersCapsuleKey".as_bytes());

global TEE_METADATA_DA_COMPONENT_CAPSULE_KEY: Field = sha256_to_field("oxideTeeMetadataCapsuleKey".as_bytes());

global TEE_WITHDRAWAL_MESSAGE_HASHES_DA_COMPONENT_CAPSULE_KEY: Field =
    sha256_to_field("oxideTeeWithdrawalMessageHashesCapsuleKey".as_bytes());

global TEE_TX_SIGNATURE_DA_COMPONENT_CAPSULE_KEY: Field = sha256_to_field("oxideTeeTxSignatureCapsuleKey".as_bytes());

pub unconstrained fn prepare_tee_notes_da_component_logs(
    address: AztecAddress,
) -> BoundedVec<BoundedVec<Field, PRIVATE_LOG_CIPHERTEXT_LEN>, MAX_NOTE_HASH_PRIVATE_LOGS> {
    let tee_notes = load_tee_notes_da_capsule(address);
    chunk_to_log_payloads(tee_notes)
}

unconstrained fn load_tee_notes_da_capsule(address: AztecAddress) -> BoundedVec<Field, MAX_NOTE_HASHES_PER_TX> {
    capsules::load(
        address,
        TEE_NOTES_DA_COMPONENT_CAPSULE_KEY,
        AztecAddress::zero(),
    )
        .unwrap()
}

pub unconstrained fn prepare_tee_required_nullifiers_da_component_logs(
    address: AztecAddress,
) -> BoundedVec<BoundedVec<Field, PRIVATE_LOG_CIPHERTEXT_LEN>, MAX_NULLIFIER_PRIVATE_LOGS> {
    let tee_required_nullifiers = load_tee_required_nullifiers_da_capsule(address);
    chunk_to_log_payloads(tee_required_nullifiers)
}

unconstrained fn load_tee_required_nullifiers_da_capsule(
    address: AztecAddress,
) -> BoundedVec<Field, MAX_NULLIFIERS_PER_TX> {
    capsules::load(
        address,
        TEE_REQUIRED_NULLIFIERS_DA_COMPONENT_CAPSULE_KEY,
        AztecAddress::zero(),
    )
        .unwrap()
}

pub unconstrained fn prepare_tee_withdrawal_message_hashes_da_component_logs(
    address: AztecAddress,
) -> BoundedVec<BoundedVec<Field, PRIVATE_LOG_CIPHERTEXT_LEN>, MAX_WITHDRAWAL_MESSAGE_HASH_PRIVATE_LOGS> {
    let tee_withdrawal_message_hashes = load_tee_withdrawal_message_hashes_da_capsule(address);
    chunk_to_log_payloads(tee_withdrawal_message_hashes)
}

unconstrained fn load_tee_withdrawal_message_hashes_da_capsule(
    address: AztecAddress,
) -> BoundedVec<Field, MAX_L2_TO_L1_MSGS_PER_TX> {
    capsules::load(
        address,
        TEE_WITHDRAWAL_MESSAGE_HASHES_DA_COMPONENT_CAPSULE_KEY,
        AztecAddress::zero(),
    )
        .unwrap()
}

pub unconstrained fn prepare_tee_tx_signature_da_component_logs(
    address: AztecAddress,
) -> BoundedVec<BoundedVec<Field, PRIVATE_LOG_CIPHERTEXT_LEN>, MAX_TX_SIGNATURE_PRIVATE_LOGS> {
    let tx_signature: BoundedVec<Field, TX_SIGNATURE_FIELDS> =
        BoundedVec::from_array(load_tee_tx_signature_da_capsule(address));
    chunk_to_log_payloads(tx_signature)
}

unconstrained fn load_tee_tx_signature_da_capsule(address: AztecAddress) -> [Field; TX_SIGNATURE_FIELDS] {
    capsules::load(
        address,
        TEE_TX_SIGNATURE_DA_COMPONENT_CAPSULE_KEY,
        AztecAddress::zero(),
    )
        .unwrap()
}

unconstrained fn chunk_to_log_payloads<let TOTAL_LEN: u32, let MAX_LOGS: u32>(
    items: BoundedVec<Field, TOTAL_LEN>,
) -> BoundedVec<BoundedVec<Field, PRIVATE_LOG_CIPHERTEXT_LEN>, MAX_LOGS> {
    // Validate MAX_LOGS is just enough to fit all the items.
    std::static_assert(
        (DA_COMPONENT_LOG_PAYLOAD_LENGTH * MAX_LOGS) >= TOTAL_LEN,
        "DA_COMPONENT_LOG_PAYLOAD_LENGTH * MAX_LOGS must be >= TOTAL_LEN",
    );
    std::static_assert(
        (DA_COMPONENT_LOG_PAYLOAD_LENGTH * (MAX_LOGS - 1)) < TOTAL_LEN,
        "DA_COMPONENT_LOG_PAYLOAD_LENGTH * (MAX_LOGS - 1) must be < TOTAL_LEN",
    );
    let mut logs = BoundedVec::new();

    let mut current_log = BoundedVec::new();

    for i in 0..items.len() {
        if (current_log.len() == current_log.max_len()) {
            logs.push(current_log);
            current_log = BoundedVec::new();
        }
        current_log.push(items.get_unchecked(i));
    }
    if (current_log.len() > 0) {
        logs.push(current_log);
    }
    logs
}

pub unconstrained fn extract_tee_notes_da_component(
    tx_effect: TxEffect,
    contract_address: AztecAddress,
) -> Option<BoundedVec<Field, MAX_NOTE_HASHES_PER_TX>> {
    fill_with_tagged_da_component(tx_effect, contract_address, TEE_NOTES_DA_TAG)
}

pub unconstrained fn extract_tee_required_nullifiers_da_component(
    tx_effect: TxEffect,
    contract_address: AztecAddress,
) -> Option<BoundedVec<Field, MAX_NULLIFIERS_PER_TX>> {
    fill_with_tagged_da_component(tx_effect, contract_address, TEE_REQUIRED_NULLIFIERS_DA_TAG)
}

pub unconstrained fn extract_tee_withdrawal_message_hashes_da_component(
    tx_effect: TxEffect,
    contract_address: AztecAddress,
) -> Option<BoundedVec<Field, MAX_L2_TO_L1_MSGS_PER_TX>> {
    fill_with_tagged_da_component(
        tx_effect,
        contract_address,
        TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
    )
}

/// Returns the LMS signature of the tx. Returns `Option::none` when the component does not have exactly
/// `TX_SIGNATURE_FIELDS` fields, or when a field holds more bytes than its part of the signature.
pub unconstrained fn extract_tee_tx_signature_da_component(
    tx_effect: TxEffect,
    contract_address: AztecAddress,
) -> Option<[u8; SIGNATURE_LENGTH]> {
    let fields: Option<BoundedVec<Field, TX_SIGNATURE_FIELDS>> =
        fill_with_tagged_da_component(tx_effect, contract_address, TEE_TX_SIGNATURE_DA_TAG);
    fields.and_then(|fields| {
        if fields.len() == TX_SIGNATURE_FIELDS {
            unpack_tx_signature(fields.storage())
        } else {
            Option::none()
        }
    })
}

/// Field `i` holds the signature bytes `31 * i` to `31 * i + 30` in its low 31 bytes, big-endian. The last field
/// holds the remaining bytes, then zeros (`packBytesToFields` in oxide-lib).
unconstrained fn unpack_tx_signature(fields: [Field; TX_SIGNATURE_FIELDS]) -> Option<[u8; SIGNATURE_LENGTH]> {
    let mut signature = [0; SIGNATURE_LENGTH];
    let mut canonical = true;
    for i in 0..TX_SIGNATURE_FIELDS {
        let bytes: [u8; 32] = fields[i].to_be_bytes();
        canonical = canonical & (bytes[0] == 0);
        for k in 0..TX_SIGNATURE_BYTES_PER_FIELD {
            let index = i * TX_SIGNATURE_BYTES_PER_FIELD + k;
            if index < SIGNATURE_LENGTH {
                signature[index] = bytes[1 + k];
            } else {
                canonical = canonical & (bytes[1 + k] == 0);
            }
        }
    }
    if canonical {
        Option::some(signature)
    } else {
        Option::none()
    }
}

/// Concatenates the payloads of every private log whose first field is `da_tag` siloed with `contract_address`.
///
/// Returns `Option::none` when they carry more than `N` fields in total.
unconstrained fn fill_with_tagged_da_component<let N: u32>(
    tx_effect: TxEffect,
    contract_address: AztecAddress,
    da_tag: Field,
) -> Option<BoundedVec<Field, N>> {
    let TAG_OFFSET: u32 = 0;
    let PAYLOAD_OFFSET: u32 = 1;
    let siloed_tag = compute_siloed_private_log_first_field(contract_address, da_tag);
    let mut fields: BoundedVec<Field, N> = BoundedVec::new();
    let mut overflow = false;

    for i in 0..tx_effect.private_logs.len() {
        let log = tx_effect.private_logs[i];
        if (log.length > TAG_OFFSET) & (log.fields[TAG_OFFSET] == siloed_tag) {
            for j in PAYLOAD_OFFSET..log.length {
                if (fields.len() < fields.max_len()) {
                    fields.push(log.fields[j]);
                } else {
                    overflow = true;
                }
            }
        }
    }

    if overflow {
        Option::none()
    } else {
        Option::some(fields)
    }
}

#[derive(Deserialize, Eq, Serialize)]
pub struct TEEMetadata {
    /// The identifier `I` of the signer's LMS key (16 bytes).
    pub lms_identifier: Field,
    /// The root `T[1]` of the signer's LMS tree (24 bytes).
    pub lms_root: Field,
    pub anchor_block_hash: Field,
    pub registration_leaf_index: Field,
}

impl TEEMetadata {
    /// True when the identifier fits 16 bytes and the root fits 24 bytes.
    pub fn has_canonical_public_key(self) -> bool {
        fits_bytes(self.lms_identifier, 16) & fits_bytes(self.lms_root, 24)
    }

    /// The signer's LMS public key `u32(LMS_TYPE) || u32(LMOTS_TYPE) || I || T[1]` (RFC 8554). Aborts when the key is
    /// not canonical.
    pub fn public_key(self) -> [u8; PUBLIC_KEY_LENGTH] {
        let lms_type: [u8; 4] = (LMS_TYPE as Field).to_be_bytes();
        let lmots_type: [u8; 4] = (LMOTS_TYPE as Field).to_be_bytes();
        let identifier: [u8; 16] = self.lms_identifier.to_be_bytes();
        let root: [u8; 24] = self.lms_root.to_be_bytes();
        lms_type.concat(lmots_type).concat(identifier).concat(root)
    }
}

fn fits_bytes(value: Field, length: u32) -> bool {
    let bytes: [u8; 32] = value.to_be_bytes();
    let mut fits = true;
    for i in 0..32 {
        if i < 32 - length {
            fits = fits & (bytes[i] == 0);
        }
    }
    fits
}

pub unconstrained fn load_tee_metadata_da_capsule(
    address: AztecAddress,
    anchor_block_header: BlockHeader,
) -> TEEMetadata {
    let metadata: TEEMetadata = capsules::load(
        address,
        TEE_METADATA_DA_COMPONENT_CAPSULE_KEY,
        AztecAddress::zero(),
    )
        .unwrap();

    // Validate block hash in the past, just in case we signed over a reorged block hash.
    assert(
        (anchor_block_header.hash() == metadata.anchor_block_hash)
            | is_block_in_archive(anchor_block_header, metadata.anchor_block_hash),
        "Anchor block hash of TEEMetadata is not in the past",
    );
    assert(metadata.has_canonical_public_key(), "TEEMetadata public key part exceeds its size");

    metadata
}

pub unconstrained fn extract_metadata_da_component(
    tx_effect: TxEffect,
    contract_address: AztecAddress,
) -> Option<TEEMetadata> {
    let metadata_index = find_tagged_da_component(tx_effect, contract_address, TEE_METADATA_DA_TAG);
    let RESERVED_SIZE_FOR_TAG: u32 = 1;
    metadata_index.and_then(|index| {
        let log = tx_effect.private_logs[index];
        // The full payload must be emitted, otherwise we would read metadata from unauthenticated padding.
        if log.length < RESERVED_SIZE_FOR_TAG + <TEEMetadata as Serialize>::N {
            Option::none()
        } else {
            let metadata = TEEMetadata::deserialize(subarray(log.fields, RESERVED_SIZE_FOR_TAG));
            if metadata.has_canonical_public_key() {
                Option::some(metadata)
            } else {
                Option::none()
            }
        }
    })
}

unconstrained fn find_tagged_da_component(
    tx_effect: TxEffect,
    contract_address: AztecAddress,
    da_tag: Field,
) -> Option<u32> {
    let TAG_OFFSET: u32 = 0;

    let siloed_tag = compute_siloed_private_log_first_field(contract_address, da_tag);
    aztec::protocol::logging::debug_log_format("Finding tagged DA component: {0}", [da_tag]);
    let mut count = 0;
    let mut index = 0;
    for i in 0..tx_effect.private_logs.len() {
        let log = tx_effect.private_logs[i];
        if (log.length > TAG_OFFSET) & (log.fields[TAG_OFFSET] == siloed_tag) {
            count += 1;
            index = i;
        }
    }
    // We don't allow multiple DA components with the same tag.
    if count == 1 {
        Option::some(index)
    } else {
        Option::none()
    }
}

// These tests are mirrored in yarn-project/oxide-lib/src/da_extractors.test.ts: every case here has a same-named
// test there with equivalent behavior. This helps ensure the enclave and the client perform equivalent validation
// checks.
mod test {
    use super::{
        extract_metadata_da_component, extract_tee_required_nullifiers_da_component,
        extract_tee_tx_signature_da_component, extract_tee_withdrawal_message_hashes_da_component, SIGNATURE_LENGTH,
        TX_SIGNATURE_FIELDS,
    };
    use aztec::protocol::{
        abis::private_log::PrivateLog,
        address::AztecAddress,
        blob_data::TxEffect,
        constants::{
            MAX_L2_TO_L1_MSGS_PER_TX, MAX_NULLIFIERS_PER_TX, PRIVATE_LOG_CIPHERTEXT_LEN, PRIVATE_LOG_SIZE_IN_FIELDS,
        },
        hash::compute_siloed_private_log_first_field,
        traits::{Empty, FromField},
    };
    use oxide_lib::constants::{
        TEE_METADATA_DA_TAG, TEE_REQUIRED_NULLIFIERS_DA_TAG, TEE_TX_SIGNATURE_DA_TAG,
        TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
    };

    global TWO_POW_128: Field = 0x100000000000000000000000000000000;
    global TWO_POW_192: Field = 0x1000000000000000000000000000000000000000000000000;
    global TWO_POW_248: Field = 0x100000000000000000000000000000000000000000000000000000000000000;
    global METADATA_PAYLOAD: [Field; 4] = [11, 12, 13, 14];
    global FULLY_EMITTED: u32 = 1 + METADATA_PAYLOAD.len();

    unconstrained fn token() -> AztecAddress {
        AztecAddress::from_field(0x1234)
    }

    /// A DA log tagged `da_tag` whose emitted payload is the `count` fields `first, first + 1, ...`.
    unconstrained fn counting_log(da_tag: Field, first: Field, count: u32) -> PrivateLog {
        let mut fields = [0; PRIVATE_LOG_SIZE_IN_FIELDS];
        fields[0] = compute_siloed_private_log_first_field(token(), da_tag);
        for i in 0..count {
            fields[1 + i] = first + i as Field;
        }
        PrivateLog::new(fields, 1 + count)
    }

    /// A metadata log with `emitted` committed fields; the payload sits at fields 1..=4 regardless.
    unconstrained fn metadata_log(payload: [Field; 4], emitted: u32) -> PrivateLog {
        let mut fields = [0; PRIVATE_LOG_SIZE_IN_FIELDS];
        fields[0] = compute_siloed_private_log_first_field(token(), TEE_METADATA_DA_TAG);
        for i in 0..4 {
            fields[1 + i] = payload[i];
        }
        PrivateLog::new(fields, emitted)
    }

    /// The tx signature logs for `fields`, in full logs and one last log with the rest.
    unconstrained fn tx_signature_logs<let N: u32>(fields: [Field; N]) -> [PrivateLog; 4] {
        let mut logs = [PrivateLog::empty(); 4];
        for i in 0..4 {
            let mut log_fields = [0; PRIVATE_LOG_SIZE_IN_FIELDS];
            log_fields[0] = compute_siloed_private_log_first_field(token(), TEE_TX_SIGNATURE_DA_TAG);
            let mut length = 1;
            for k in 0..PRIVATE_LOG_CIPHERTEXT_LEN {
                let index = i * PRIVATE_LOG_CIPHERTEXT_LEN + k;
                if index < N {
                    log_fields[1 + k] = fields[index];
                    length += 1;
                }
            }
            if length > 1 {
                logs[i] = PrivateLog::new(log_fields, length);
            }
        }
        logs
    }

    /// The packed signature whose byte `j` is `(j + 1) % 256`.
    unconstrained fn tx_signature_fields() -> [Field; TX_SIGNATURE_FIELDS] {
        let mut fields = [0; TX_SIGNATURE_FIELDS];
        for i in 0..TX_SIGNATURE_FIELDS {
            let mut value = 0;
            for k in 0..31 {
                let index = 31 * i + k;
                let byte = if index < SIGNATURE_LENGTH {
                    ((index + 1) % 256) as Field
                } else {
                    0
                };
                value = value * 256 + byte;
            }
            fields[i] = value;
        }
        fields
    }

    unconstrained fn effect_with<let L: u32>(logs: [PrivateLog; L]) -> TxEffect {
        let mut effect = TxEffect::empty();
        for i in 0..L {
            effect.private_logs[i] = logs[i];
        }
        effect
    }

    #[test]
    unconstrained fn da_set_reads_the_emitted_payload() {
        let effect = effect_with([counting_log(TEE_REQUIRED_NULLIFIERS_DA_TAG, 1, 3)]);
        let got = extract_tee_required_nullifiers_da_component(effect, token()).unwrap();
        assert_eq(got.len(), 3);
        assert_eq(got.get(0), 1);
        assert_eq(got.get(1), 2);
        assert_eq(got.get(2), 3);
    }

    #[test]
    unconstrained fn da_set_reads_a_trailing_zero_as_an_element() {
        // A submitter can emit the signed set's own zero padding as an extra element; nothing in the log distinguishes
        // the two. The digest, which covers the element count, is what rejects it.
        let mut log = counting_log(TEE_REQUIRED_NULLIFIERS_DA_TAG, 1, 3);
        log.fields[3] = 0;
        let got = extract_tee_required_nullifiers_da_component(effect_with([log]), token()).unwrap();
        assert_eq(got.len(), 3);
        assert_eq(got.get(2), 0);
    }

    #[test]
    unconstrained fn da_set_ignores_a_tag_in_unauthenticated_padding() {
        let mut log = counting_log(TEE_REQUIRED_NULLIFIERS_DA_TAG, 1, 3);
        log.length = 0;
        let got = extract_tee_required_nullifiers_da_component(effect_with([log]), token()).unwrap();
        assert_eq(got.len(), 0);
    }

    #[test]
    unconstrained fn da_set_reads_exactly_the_per_tx_cap() {
        let effect = effect_with(
            [
                counting_log(
                    TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
                    1,
                    MAX_L2_TO_L1_MSGS_PER_TX,
                ),
            ],
        );
        let got = extract_tee_withdrawal_message_hashes_da_component(effect, token()).unwrap();
        assert_eq(got.len(), MAX_L2_TO_L1_MSGS_PER_TX);
        assert_eq(got.get(MAX_L2_TO_L1_MSGS_PER_TX - 1), MAX_L2_TO_L1_MSGS_PER_TX as Field);
    }

    #[test]
    unconstrained fn da_set_rejects_more_elements_than_the_per_tx_cap() {
        let effect = effect_with(
            [
                counting_log(
                    TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
                    1,
                    MAX_L2_TO_L1_MSGS_PER_TX + 1,
                ),
            ],
        );
        assert(extract_tee_withdrawal_message_hashes_da_component(effect, token()).is_none());
    }

    #[test]
    unconstrained fn da_set_rejects_the_cap_exceeded_across_two_logs() {
        let effect = effect_with([
            counting_log(
                TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
                1,
                MAX_L2_TO_L1_MSGS_PER_TX,
            ),
            counting_log(TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG, 0xdead, 1),
        ]);
        assert(extract_tee_withdrawal_message_hashes_da_component(effect, token()).is_none());
    }

    #[test]
    unconstrained fn da_set_reads_a_cap_spread_across_full_logs() {
        // 64 nullifiers: four full logs and one carrying the remaining four.
        let full = PRIVATE_LOG_CIPHERTEXT_LEN;
        let rest = MAX_NULLIFIERS_PER_TX - 4 * full;
        let effect = effect_with([
            counting_log(TEE_REQUIRED_NULLIFIERS_DA_TAG, 1, full),
            counting_log(TEE_REQUIRED_NULLIFIERS_DA_TAG, 1 + full as Field, full),
            counting_log(TEE_REQUIRED_NULLIFIERS_DA_TAG, 1 + 2 * full as Field, full),
            counting_log(TEE_REQUIRED_NULLIFIERS_DA_TAG, 1 + 3 * full as Field, full),
            counting_log(TEE_REQUIRED_NULLIFIERS_DA_TAG, 1 + 4 * full as Field, rest),
        ]);
        let got = extract_tee_required_nullifiers_da_component(effect, token()).unwrap();
        assert_eq(got.len(), MAX_NULLIFIERS_PER_TX);
        assert_eq(got.get(MAX_NULLIFIERS_PER_TX - 1), MAX_NULLIFIERS_PER_TX as Field);
    }

    #[test]
    unconstrained fn da_set_rejects_a_cap_spread_across_full_logs_exceeded_by_one() {
        let full = PRIVATE_LOG_CIPHERTEXT_LEN;
        let rest = MAX_NULLIFIERS_PER_TX - 4 * full;
        let effect = effect_with([
            counting_log(TEE_REQUIRED_NULLIFIERS_DA_TAG, 1, full),
            counting_log(TEE_REQUIRED_NULLIFIERS_DA_TAG, 1 + full as Field, full),
            counting_log(TEE_REQUIRED_NULLIFIERS_DA_TAG, 1 + 2 * full as Field, full),
            counting_log(TEE_REQUIRED_NULLIFIERS_DA_TAG, 1 + 3 * full as Field, full),
            counting_log(
                TEE_REQUIRED_NULLIFIERS_DA_TAG,
                1 + 4 * full as Field,
                rest + 1,
            ),
        ]);
        assert(extract_tee_required_nullifiers_da_component(effect, token()).is_none());
    }

    #[test]
    unconstrained fn metadata_reads_a_fully_emitted_log() {
        let effect = effect_with([metadata_log(METADATA_PAYLOAD, FULLY_EMITTED)]);
        let metadata = extract_metadata_da_component(effect, token()).unwrap();
        assert_eq(metadata.lms_identifier, 11);
        assert_eq(metadata.lms_root, 12);
        assert_eq(metadata.anchor_block_hash, 13);
        assert_eq(metadata.registration_leaf_index, 14);
    }

    #[test]
    unconstrained fn metadata_rejects_a_tag_in_unauthenticated_padding() {
        let effect = effect_with([metadata_log(METADATA_PAYLOAD, 0)]);
        assert(extract_metadata_da_component(effect, token()).is_none());
    }

    #[test]
    unconstrained fn metadata_rejects_a_payload_not_fully_emitted() {
        for emitted in 1..FULLY_EMITTED {
            let effect = effect_with([metadata_log(METADATA_PAYLOAD, emitted)]);
            assert(extract_metadata_da_component(effect, token()).is_none());
        }
    }

    #[test]
    unconstrained fn metadata_rejects_two_tagged_logs() {
        let effect = effect_with([
            metadata_log(METADATA_PAYLOAD, FULLY_EMITTED),
            metadata_log(METADATA_PAYLOAD, FULLY_EMITTED),
        ]);
        assert(extract_metadata_da_component(effect, token()).is_none());
    }

    #[test]
    unconstrained fn metadata_ignores_a_log_of_another_token() {
        let effect = effect_with([metadata_log(METADATA_PAYLOAD, FULLY_EMITTED)]);
        assert(extract_metadata_da_component(effect, AztecAddress::from_field(0x5678)).is_none());
    }

    #[test]
    unconstrained fn metadata_reads_a_key_at_its_size_boundary() {
        let effect = effect_with(
            [metadata_log([TWO_POW_128 - 1, TWO_POW_192 - 1, 13, 14], FULLY_EMITTED)],
        );
        let metadata = extract_metadata_da_component(effect, token()).unwrap();
        assert_eq(metadata.lms_identifier, TWO_POW_128 - 1);
        assert_eq(metadata.lms_root, TWO_POW_192 - 1);
    }

    #[test]
    unconstrained fn metadata_rejects_a_key_part_wider_than_its_size() {
        let wide_identifier = effect_with([metadata_log([TWO_POW_128, 12, 13, 14], FULLY_EMITTED)]);
        assert(extract_metadata_da_component(wide_identifier, token()).is_none());
        let wide_root = effect_with([metadata_log([11, TWO_POW_192, 13, 14], FULLY_EMITTED)]);
        assert(extract_metadata_da_component(wide_root, token()).is_none());
    }

    #[test]
    unconstrained fn tx_signature_reads_the_bytes_across_its_logs() {
        let signature = extract_tee_tx_signature_da_component(
            effect_with(tx_signature_logs(tx_signature_fields())),
            token(),
        )
            .unwrap();
        for i in 0..signature.len() {
            assert_eq(signature[i], ((i + 1) % 256) as u8);
        }
    }

    #[test]
    unconstrained fn tx_signature_rejects_a_missing_field() {
        let fields = tx_signature_fields();
        let mut short: [Field; TX_SIGNATURE_FIELDS - 1] = [0; TX_SIGNATURE_FIELDS - 1];
        for i in 0..short.len() {
            short[i] = fields[i];
        }
        assert(extract_tee_tx_signature_da_component(effect_with(tx_signature_logs(short)), token()).is_none());
    }

    #[test]
    unconstrained fn tx_signature_rejects_an_extra_field() {
        let fields = tx_signature_fields();
        let mut long: [Field; TX_SIGNATURE_FIELDS + 1] = [0; TX_SIGNATURE_FIELDS + 1];
        for i in 0..fields.len() {
            long[i] = fields[i];
        }
        assert(extract_tee_tx_signature_da_component(effect_with(tx_signature_logs(long)), token()).is_none());
    }

    #[test]
    unconstrained fn tx_signature_rejects_a_field_wider_than_its_bytes() {
        let mut wide_full = tx_signature_fields();
        wide_full[0] += TWO_POW_248;
        assert(extract_tee_tx_signature_da_component(effect_with(tx_signature_logs(wide_full)), token()).is_none());
        let mut wide_last = tx_signature_fields();
        wide_last[TX_SIGNATURE_FIELDS - 1] += 1;
        assert(extract_tee_tx_signature_da_component(effect_with(tx_signature_logs(wide_last)), token()).is_none());
    }
}
