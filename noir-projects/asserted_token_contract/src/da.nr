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
        hash::sha256_to_field,
        traits::{Deserialize, Hash, Serialize},
    },
    utils::array::subarray,
};

// We need to subtract 1 for the DA tag.
global DA_COMPONENT_LOG_PAYLOAD_LENGTH: u32 = PRIVATE_LOG_CIPHERTEXT_LEN - 1;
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
global TEE_NOTES_DA_TAG: Field = sha256_to_field("oxideTeeNotes".as_bytes());

global TEE_REQUIRED_NULLIFIERS_DA_COMPONENT_CAPSULE_KEY: Field =
    sha256_to_field("oxideTeeRequiredNullifiersCapsuleKey".as_bytes());
global TEE_REQUIRED_NULLIFIERS_DA_TAG: Field =
    sha256_to_field("oxideTeeRequiredNullifiers".as_bytes());

global TEE_METADATA_DA_COMPONENT_CAPSULE_KEY: Field =
    sha256_to_field("oxideTeeMetadataCapsuleKey".as_bytes());
pub global TEE_METADATA_DA_TAG: Field = sha256_to_field("oxideTeeMetadata".as_bytes());

global TEE_WITHDRAWAL_MESSAGE_HASHES_DA_COMPONENT_CAPSULE_KEY: Field =
    sha256_to_field("oxideTeeWithdrawalMessageHashesCapsuleKey".as_bytes());
pub global TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG: Field =
    sha256_to_field("oxideTeeWithdrawalMessageHashes".as_bytes());

pub unconstrained fn prepare_tee_notes_da_component_logs(
    address: AztecAddress,
) -> BoundedVec<BoundedVec<Field, PRIVATE_LOG_CIPHERTEXT_LEN>, MAX_NOTE_HASH_PRIVATE_LOGS> {
    let tee_notes = load_tee_notes_da_capsule(address);
    chunk_to_log_payloads(tee_notes, TEE_NOTES_DA_TAG)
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
    chunk_to_log_payloads(tee_required_nullifiers, TEE_REQUIRED_NULLIFIERS_DA_TAG)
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
    chunk_to_log_payloads(
        tee_withdrawal_message_hashes,
        TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
    )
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
    da_tag: Field,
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
    let mut logs: BoundedVec<BoundedVec<Field, PRIVATE_LOG_CIPHERTEXT_LEN>, MAX_LOGS> =
        BoundedVec::new();

    let mut current_log: BoundedVec<Field, PRIVATE_LOG_CIPHERTEXT_LEN> = BoundedVec::new();
    current_log.push(da_tag);

    for i in 0..items.len() {
        if (current_log.len() == current_log.max_len()) {
            logs.push(current_log);
            current_log = BoundedVec::new();
            current_log.push(da_tag);
        }
        current_log.push(items.get_unchecked(i));
    }
    if (current_log.len() > 0) {
        logs.push(current_log);
    }
    logs
}

pub fn extract_tee_notes_da_component(
    tx_effect: TxEffect,
) -> BoundedVec<Field, MAX_NOTE_HASHES_PER_TX> {
    fill_with_tagged_da_component(tx_effect, TEE_NOTES_DA_TAG)
}

pub fn extract_tee_required_nullifiers_da_component(
    tx_effect: TxEffect,
) -> BoundedVec<Field, MAX_NULLIFIERS_PER_TX> {
    fill_with_tagged_da_component(tx_effect, TEE_REQUIRED_NULLIFIERS_DA_TAG)
}

pub fn extract_tee_withdrawal_message_hashes_da_component(
    tx_effect: TxEffect,
) -> BoundedVec<Field, MAX_L2_TO_L1_MSGS_PER_TX> {
    fill_with_tagged_da_component(tx_effect, TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG)
}

fn fill_with_tagged_da_component<let N: u32>(
    tx_effect: TxEffect,
    da_tag: Field,
) -> BoundedVec<Field, N> {
    let mut fields: BoundedVec<Field, N> = BoundedVec::new();

    for i in 0..tx_effect.private_logs.len() {
        let log = tx_effect.private_logs[i];
        // da tag is expected at index 1
        if (log.length > 1) & (log.fields[1] == da_tag) {
            for j in 2..log.length {
                if (fields.len() < fields.max_len()) {
                    fields.push(log.fields[j]);
                }
            }
        }
    }

    fields
}

// The TEE signer is a secp256k1 keypair, whose coordinates do not fit in a single BN254 field.
// Each coordinate is split into a (hi, lo) pair of u128-bounded fields, big-endian: the high half
// holds bytes [0..16] of the 32-byte coordinate, the low half holds bytes [16..32]. The same
// layout is used in `consume_signer_registration` and in `approved_signers` keying, and it maps
// 1:1 onto the `[u128; 2]` shape `k1_verify::safe_verify_signature` expects.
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

pub fn extract_metadata_da_component(tx_effect: TxEffect) -> Option<TEEMetadata> {
    let metadata_index = find_tagged_da_component(tx_effect, TEE_METADATA_DA_TAG);
    metadata_index.map(|index| {
        TEEMetadata::deserialize(subarray(tx_effect.private_logs[index].fields, 2))
    })
}

fn find_tagged_da_component(tx_effect: TxEffect, da_tag: Field) -> Option<u32> {
    aztec::protocol::logging::debug_log_format("Finding tagged DA component: {0}", [da_tag]);
    let mut count = 0;
    let mut index = 0;
    for i in 0..tx_effect.private_logs.len() {
        let log = tx_effect.private_logs[i];
        // da tag is expected at index 1
        if (log.length > 1) & (log.fields[1] == da_tag) {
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
