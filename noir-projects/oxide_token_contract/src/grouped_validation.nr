use crate::{
    attested_operation::{effect_digest, issuance_nullifier, OperationManifest},
    da::TEEMetadata,
    hardened_note::HardenedNote,
    k1_verify::safe_verify_signature,
};
use aztec::{
    note::note_interface::NoteHash,
    protocol::{
        address::{AztecAddress, EthAddress},
        blob_data::TxEffect,
        hash::{compute_siloed_note_hash, compute_siloed_nullifier, compute_siloed_private_log_first_field},
        traits::{Deserialize, Serialize},
    },
    utils::array::subarray,
};
use oxide_lib::constants::OPERATION_MANIFEST_DA_TAG;

global GROUP_FIELDS: u32 = <OperationManifest as Serialize>::N + <TEEMetadata as Serialize>::N;
global CHUNK_FIELDS: u32 = 12;
global GROUP_CHUNKS: u32 = (GROUP_FIELDS + CHUNK_FIELDS - 1) / CHUNK_FIELDS;

fn canonical_length(value: Field, limit: u32) -> bool {
    let length = value as u32;
    (value == length as Field) & (length <= limit)
}

pub unconstrained fn extract_group(
    effect: TxEffect,
    token: AztecAddress,
    digest: Field,
) -> Option<(OperationManifest, TEEMetadata)> {
    std::static_assert(GROUP_CHUNKS == 2, "group decoder requires two chunks");
    let tag = compute_siloed_private_log_first_field(token, OPERATION_MANIFEST_DA_TAG);
    let mut result = Option::none();
    for i in 0..effect.private_logs.len() {
        let first = effect.private_logs[i];
        if (first.length == 15) & (first.fields[0] == tag) & (first.fields[1] == digest) & (first.fields[2] == 0) {
            for j in 0..effect.private_logs.len() {
                let second = effect.private_logs[j];
                if (second.length == GROUP_FIELDS - CHUNK_FIELDS + 3)
                    & (second.fields[0] == tag)
                    & (second.fields[1] == digest)
                    & (second.fields[2] == 1) {
                    let mut fields = [0; GROUP_FIELDS];
                    for k in 0..12 {
                        fields[k] = first.fields[3 + k];
                    }
                    for k in 12..GROUP_FIELDS {
                        fields[k] = second.fields[3 + k - 12];
                    }
                    if (fields[0] == 1)
                        & canonical_length(fields[9], 4)
                        & canonical_length(fields[12], 2)
                        & canonical_length(fields[14], 1) {
                        let manifest = OperationManifest::deserialize(subarray(fields, 0));
                        let metadata = TEEMetadata::deserialize(subarray(fields, <OperationManifest as Serialize>::N));
                        if metadata.has_canonical_key_halves() & (manifest.digest() == digest) {
                            result = Option::some((manifest, metadata));
                        }
                    }
                }
            }
        }
    }
    result
}

fn count<let N: u32>(values: [Field; N], value: Field) -> u32 {
    let mut result = 0;
    for i in 0..N {
        if values[i] == value {
            result += 1;
        }
    }
    result
}

pub unconstrained fn validate_hardened_note(
    note: HardenedNote,
    token: AztecAddress,
    portal: EthAddress,
    registry: EthAddress,
    slot: Field,
    owner: AztecAddress,
    maybe_effect: Option<TxEffect>,
) -> Option<Field> {
    if maybe_effect.is_none() | (slot != oxide_lib::constants::HARDENED_BALANCES_STORAGE_SLOT) | (note.amount == 0) {
        Option::none()
    } else {
        let effect = maybe_effect.unwrap_unchecked();
        let group = extract_group(effect, token, note.manifest_digest);
        if group.is_none() {
            Option::none()
        } else {
            let (manifest, metadata) = group.unwrap_unchecked();
            let commitment = compute_siloed_note_hash(token, note.compute_note_hash(owner, slot, note.randomness));
            let mut valid = (manifest.token == token)
                & (manifest.portal == portal)
                & (manifest.registry == registry)
                & (metadata.anchor_block_hash == manifest.anchor_hash)
                & (effect.revert_code == 0)
                & (note.output_index < manifest.output_commitments.len());
            if note.output_index < manifest.output_commitments.len() {
                valid = valid & (manifest.output_commitments.get_unchecked(note.output_index) == commitment);
            }
            for i in 0..manifest.input_nullifiers.len() {
                valid = valid
                    & (
                        count(
                            effect.nullifiers,
                            manifest.input_nullifiers.get_unchecked(i),
                        )
                            == 1
                    );
                for j in 0..i {
                    valid = valid
                        & (manifest.input_nullifiers.get_unchecked(i) != manifest.input_nullifiers.get_unchecked(j));
                }
            }
            for i in 0..manifest.output_commitments.len() {
                let output = manifest.output_commitments.get_unchecked(i);
                valid = valid
                    & crate::validation::validate_siloed_vs_unique_note_hash(output, effect)
                    & (
                        count(
                            effect.nullifiers,
                            compute_siloed_nullifier(token, issuance_nullifier(output)),
                        )
                            == 1
                    );
                for j in 0..i {
                    valid = valid & (output != manifest.output_commitments.get_unchecked(j));
                }
            }
            for i in 0..manifest.withdrawal_hashes.len() {
                valid = valid
                    & (
                        count(
                            effect.l2_to_l1_msgs,
                            manifest.withdrawal_hashes.get_unchecked(i),
                        )
                            == 1
                    );
            }
            if valid & crate::validation::validate_signer_registration(metadata, registry) {
                if safe_verify_signature(
                    [metadata.pub_key_x_hi as u128, metadata.pub_key_x_lo as u128],
                    [metadata.pub_key_y_hi as u128, metadata.pub_key_y_lo as u128],
                    note.signature,
                    effect_digest(note.manifest_digest, 0, note.output_index, commitment),
                ) {
                    Option::some(manifest.anchor_hash)
                } else {
                    Option::none()
                }
            } else {
                Option::none()
            }
        }
    }
}

mod test {
    use crate::{attested_operation::OperationManifest, da::TEEMetadata};
    use super::{extract_group, GROUP_FIELDS};
    use aztec::protocol::{
        abis::private_log::PrivateLog,
        address::{AztecAddress, EthAddress},
        blob_data::TxEffect,
        constants::PRIVATE_LOG_SIZE_IN_FIELDS,
        hash::compute_siloed_private_log_first_field,
        traits::{Empty, FromField, Serialize},
    };

    fn manifest() -> OperationManifest {
        OperationManifest {
            version: 1,
            anchor_hash: 10,
            token: AztecAddress::from_field(11),
            portal: EthAddress::from_field(12),
            registry: EthAddress::from_field(13),
            input_nullifiers: BoundedVec::from_array([14]),
            output_commitments: BoundedVec::from_array([15, 16]),
            withdrawal_hashes: BoundedVec::new(),
        }
    }

    fn metadata() -> TEEMetadata {
        TEEMetadata {
            pub_key_x_hi: 1,
            pub_key_x_lo: 2,
            pub_key_y_hi: 3,
            pub_key_y_lo: 4,
            anchor_block_hash: 10,
            registration_leaf_index: 5,
        }
    }

    fn chunk(fields: [Field; GROUP_FIELDS], digest: Field, index: u32) -> PrivateLog {
        let count = if index == 0 { 12 } else { GROUP_FIELDS - 12 };
        let mut log_fields = [0; PRIVATE_LOG_SIZE_IN_FIELDS];
        log_fields[0] = compute_siloed_private_log_first_field(
            manifest().token,
            oxide_lib::constants::OPERATION_MANIFEST_DA_TAG,
        );
        log_fields[1] = digest;
        log_fields[2] = index as Field;
        for j in 0..count {
            log_fields[3 + j] = fields[index * 12 + j];
        }
        PrivateLog::new(log_fields, count + 3)
    }

    fn effect() -> TxEffect {
        let mut effect = TxEffect::empty();
        let fields = manifest().serialize().concat(metadata().serialize());
        effect.private_logs[0] = chunk(fields, manifest().digest(), 0);
        effect.private_logs[1] = chunk(fields, manifest().digest(), 1);
        effect
    }

    #[test]
    unconstrained fn decodes_actual_publication() {
        let env = aztec::test::helpers::test_environment::TestEnvironment::new();
        let inputs = env.private_context_at(manifest().token, |context| {
            crate::attested_operation::publish_manifest(context, manifest(), metadata());
            context.finish()
        });
        let mut tx = TxEffect::empty();
        for i in 0..inputs.private_logs.length {
            let mut log = inputs.private_logs.array[i].inner.log;
            log.fields[0] = compute_siloed_private_log_first_field(manifest().token, log.fields[0]);
            tx.private_logs[i] = log;
        }
        let (decoded, signer) = extract_group(tx, manifest().token, manifest().digest()).unwrap();
        assert_eq(decoded.serialize(), manifest().serialize());
        assert_eq(signer.serialize(), metadata().serialize());
    }

    #[test]
    unconstrained fn reads_complete_group_independent_of_log_order() {
        let mut tx = effect();
        let first = tx.private_logs[0];
        tx.private_logs[0] = tx.private_logs[1];
        tx.private_logs[1] = first;
        let (group, signer) = extract_group(tx, manifest().token, manifest().digest()).unwrap();
        assert_eq(group.serialize(), manifest().serialize());
        assert_eq(signer.serialize(), metadata().serialize());
    }

    #[test]
    unconstrained fn rejects_missing_group_chunk() {
        let mut tx = effect();
        tx.private_logs[1].length = 0;
        assert(extract_group(tx, manifest().token, manifest().digest()).is_none());
    }

    #[test]
    unconstrained fn accepts_duplicate_group_chunk() {
        let mut tx = effect();
        tx.private_logs[2] = tx.private_logs[0];
        assert(extract_group(tx, manifest().token, manifest().digest()).is_some());
    }

    #[test]
    unconstrained fn rejects_truncated_chunk_with_padding() {
        let mut tx = effect();
        tx.private_logs[1].length -= 1;
        assert(extract_group(tx, manifest().token, manifest().digest()).is_none());
    }

    #[test]
    unconstrained fn ignores_unrelated_malformed_log() {
        let mut tx = effect();
        tx.private_logs[2] = tx.private_logs[0];
        tx.private_logs[2].length = 16;
        tx.private_logs[2].fields[2] = 999;
        assert(extract_group(tx, manifest().token, manifest().digest()).is_some());
    }

    #[test]
    unconstrained fn rejects_wrong_group_digest() {
        assert(extract_group(effect(), manifest().token, manifest().digest() + 1).is_none());
    }

    #[test]
    unconstrained fn rejects_malformed_vector_length_without_panic() {
        let mut tx = effect();
        tx.private_logs[0].fields[3 + 9] = 5;
        assert(extract_group(tx, manifest().token, manifest().digest()).is_none());
    }

    #[test]
    unconstrained fn rejects_malformed_chunk_index_without_panic() {
        let mut tx = effect();
        tx.private_logs[1].fields[2] = 0x100000000;
        assert(extract_group(tx, manifest().token, manifest().digest()).is_none());
    }
}
