use super::utils::is_block_in_archive;
use aztec::{
    oracle::capsules,
    protocol::{
        abis::block_header::BlockHeader,
        address::AztecAddress,
        blob_data::TxEffect,
        constants::{
            MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX,
            PRIVATE_LOG_CIPHERTEXT_LEN,
        },
        hash::{compute_siloed_private_log_first_field, sha256_to_field},
        traits::{Deserialize, Hash, Serialize},
    },
    utils::array::subarray,
};
use oxide_lib::constants::{
    TEE_METADATA_DA_TAG, TEE_NOTES_DA_TAG, TEE_REQUIRED_NULLIFIERS_DA_TAG,
    TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
};

global DA_COMPONENT_LOG_PAYLOAD_LENGTH: u32 = PRIVATE_LOG_CIPHERTEXT_LEN;
global MAX_NOTE_HASH_PRIVATE_LOGS: u32 = (
    MAX_NOTE_HASHES_PER_TX + DA_COMPONENT_LOG_PAYLOAD_LENGTH - 1
)
    / DA_COMPONENT_LOG_PAYLOAD_LENGTH;
global MAX_NULLIFIER_PRIVATE_LOGS: u32 =
    (MAX_NULLIFIERS_PER_TX + DA_COMPONENT_LOG_PAYLOAD_LENGTH - 1) / DA_COMPONENT_LOG_PAYLOAD_LENGTH;
global MAX_WITHDRAWAL_MESSAGE_HASH_PRIVATE_LOGS: u32 = (
    MAX_L2_TO_L1_MSGS_PER_TX + DA_COMPONENT_LOG_PAYLOAD_LENGTH - 1
)
    / DA_COMPONENT_LOG_PAYLOAD_LENGTH;

global TEE_NOTES_DA_COMPONENT_CAPSULE_KEY: Field =
    sha256_to_field("oxideTeeNotesCapsuleKey".as_bytes());

global TEE_REQUIRED_NULLIFIERS_DA_COMPONENT_CAPSULE_KEY: Field =
    sha256_to_field("oxideTeeRequiredNullifiersCapsuleKey".as_bytes());

global TEE_METADATA_DA_COMPONENT_CAPSULE_KEY: Field =
    sha256_to_field("oxideTeeMetadataCapsuleKey".as_bytes());

global TEE_WITHDRAWAL_MESSAGE_HASHES_DA_COMPONENT_CAPSULE_KEY: Field =
    sha256_to_field("oxideTeeWithdrawalMessageHashesCapsuleKey".as_bytes());

pub unconstrained fn prepare_tee_notes_da_component_logs(
    address: AztecAddress,
) -> BoundedVec<BoundedVec<Field, PRIVATE_LOG_CIPHERTEXT_LEN>, MAX_NOTE_HASH_PRIVATE_LOGS> {
    let tee_notes = load_tee_notes_da_capsule(address);
    chunk_to_log_payloads(tee_notes)
}

unconstrained fn load_tee_notes_da_capsule(
    address: AztecAddress,
) -> BoundedVec<Field, MAX_NOTE_HASHES_PER_TX> {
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

/// Collects the payload of every log tagged `da_tag`, or none if the emitted set is not canonical: no zero element, at
/// most N elements. Mirrors findAllTaggedDaComponents in yarn-project/oxide-lib/src/da_extractors.ts, rejections
/// included — a set only one of the two readers accepts leaves the note's owner a balance no enclave will co-sign.
///
/// Zero is the padding of the fixed-width arrays the TEE signs, so a set of length n and one of length n+1 ending in
/// zero share a signed preimage; excluding zero is what makes that preimage bind cardinality. Overlong sets are
/// rejected rather than truncated, or the prefix would carry a signature the emitted set never earned.
unconstrained fn fill_with_tagged_da_component<let N: u32>(
    tx_effect: TxEffect,
    contract_address: AztecAddress,
    da_tag: Field,
) -> Option<BoundedVec<Field, N>> {
    let TAG_OFFSET: u32 = 0;
    let PAYLOAD_OFFSET: u32 = 1;
    let siloed_tag = compute_siloed_private_log_first_field(contract_address, da_tag);
    let mut fields: BoundedVec<Field, N> = BoundedVec::new();
    let mut canonical = true;

    for i in 0..tx_effect.private_logs.len() {
        let log = tx_effect.private_logs[i];
        if (log.length > TAG_OFFSET) & (log.fields[TAG_OFFSET] == siloed_tag) {
            for j in PAYLOAD_OFFSET..log.length {
                if (log.fields[j] == 0) | (fields.len() == fields.max_len()) {
                    canonical = false;
                } else {
                    fields.push(log.fields[j]);
                }
            }
        }
    }

    if canonical {
        Option::some(fields)
    } else {
        Option::none()
    }
}

#[derive(Deserialize, Eq, Serialize)]
pub struct TEEMetadata {
    pub pub_key_x_hi: Field,
    pub pub_key_x_lo: Field,
    pub pub_key_y_hi: Field,
    pub pub_key_y_lo: Field,
    pub anchor_block_hash: Field,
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

    metadata
}

pub unconstrained fn extract_metadata_da_component(
    tx_effect: TxEffect,
    contract_address: AztecAddress,
) -> Option<TEEMetadata> {
    let metadata_index = find_tagged_da_component(tx_effect, contract_address, TEE_METADATA_DA_TAG);
    let RESERVED_SIZE_FOR_TAG: u32 = 1;
    metadata_index.map(|index| {
        let log = tx_effect.private_logs[index];
        // The full payload must be emitted, otherwise we would read metadata from unauthenticated padding.
        assert(
            log.length >= RESERVED_SIZE_FOR_TAG + <TEEMetadata as Serialize>::N,
            "Metadata DA log payload is not fully emitted",
        );
        TEEMetadata::deserialize(subarray(log.fields, RESERVED_SIZE_FOR_TAG))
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
