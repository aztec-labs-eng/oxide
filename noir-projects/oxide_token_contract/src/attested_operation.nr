use crate::{da::TEEMetadata, k1_verify::{safe_verify_signature, Signature}};
use aztec::protocol::{
    address::{AztecAddress, EthAddress},
    constants::{MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX},
    hash::poseidon2_hash,
    traits::{Deserialize, Serialize},
};

use oxide_lib::constants::{
    MAX_OPERATION_INPUTS, MAX_OPERATION_OUTPUTS, MAX_OPERATION_WITHDRAWALS, OPERATION_EFFECT_DOMAIN,
    OPERATION_MANIFEST_DOMAIN,
};

#[derive(Deserialize, Serialize)]
pub struct OperationIntent {
    pub from: AztecAddress,
    pub to: AztecAddress,
    pub amount: u128,
    pub withdraw: bool,
    pub executor: EthAddress,
    pub user_payload_hash: Field,
    pub prover_tip: u128,
}

impl OperationIntent {
    pub fn validate(self, max_note_amount: u128) {
        assert(self.amount > 0, "operation amount is zero");
        assert(self.amount <= max_note_amount, "amount exceeds max note amount");
        if self.withdraw {
            assert(self.to == AztecAddress::zero(), "withdraw recipient must be zero");
            assert(self.executor != EthAddress::zero(), "withdraw executor zero");
            assert(self.prover_tip <= self.amount, "prover tip exceeds amount");
        } else {
            assert(self.to != AztecAddress::zero(), "transfer recipient zero");
            assert(self.executor == EthAddress::zero(), "transfer executor must be zero");
            assert(self.user_payload_hash == 0, "transfer payload must be zero");
            assert(self.prover_tip == 0, "transfer tip must be zero");
        }
    }
}

#[derive(Deserialize, Serialize)]
pub struct OperationManifest {
    pub version: u32,
    pub anchor_hash: Field,
    pub token: AztecAddress,
    pub portal: EthAddress,
    pub registry: EthAddress,
    pub input_nullifiers: BoundedVec<Field, MAX_OPERATION_INPUTS>,
    pub output_commitments: BoundedVec<Field, MAX_OPERATION_OUTPUTS>,
    pub withdrawal_hashes: BoundedVec<Field, MAX_OPERATION_WITHDRAWALS>,
}

impl OperationManifest {
    pub fn digest(self) -> Field {
        assert(self.version == 1, "unsupported operation version");
        assert(MAX_OPERATION_INPUTS + MAX_OPERATION_OUTPUTS <= MAX_NULLIFIERS_PER_TX);
        assert(MAX_OPERATION_OUTPUTS <= MAX_NOTE_HASHES_PER_TX);
        assert(MAX_OPERATION_WITHDRAWALS <= MAX_L2_TO_L1_MSGS_PER_TX);
        poseidon2_hash([OPERATION_MANIFEST_DOMAIN].concat(self.serialize()))
    }
}

pub fn effect_digest(manifest_digest: Field, kind: u8, index: u32, commitment: Field) -> Field {
    assert(kind <= 1, "unsupported operation effect kind");
    poseidon2_hash(
        [OPERATION_EFFECT_DOMAIN, manifest_digest, kind as Field, index as Field, commitment],
    )
}

pub fn assert_effect_signature(
    metadata: TEEMetadata,
    signature: Signature,
    manifest_digest: Field,
    kind: u8,
    index: u32,
    commitment: Field,
) {
    assert(
        safe_verify_signature(
            [metadata.pub_key_x_hi as u128, metadata.pub_key_x_lo as u128],
            [metadata.pub_key_y_hi as u128, metadata.pub_key_y_lo as u128],
            signature,
            effect_digest(manifest_digest, kind, index, commitment),
        ),
        "invalid operation effect signature",
    );
}

#[test]
fn effect_digest_binds_group_kind_index_and_commitment() {
    let digest = effect_digest(1, 0, 0, 2);
    assert(digest != effect_digest(2, 0, 0, 2));
    assert(digest != effect_digest(1, 1, 0, 2));
    assert(digest != effect_digest(1, 0, 1, 2));
    assert(digest != effect_digest(1, 0, 0, 3));
}

#[test(should_fail)]
fn rejects_unknown_effect_kind() {
    let _ = effect_digest(1, 2, 0, 2);
}

#[derive(Deserialize, Serialize)]
pub struct OperationAttestation {
    pub metadata_fields: [Field; 6],
    pub output_randomness: [Field; MAX_OPERATION_OUTPUTS],
    pub output_signatures: [Signature; MAX_OPERATION_OUTPUTS],
    pub withdrawal_randomness: Field,
    pub withdrawal_signature: Signature,
}

impl OperationAttestation {
    pub fn metadata(self) -> TEEMetadata {
        TEEMetadata::deserialize(self.metadata_fields)
    }
}

pub unconstrained fn load_attestation(token: AztecAddress, intent: OperationIntent) -> OperationAttestation {
    aztec::oracle::capsules::load(
        token,
        poseidon2_hash(
            [oxide_lib::constants::OPERATION_WITNESS_CAPSULE].concat(intent.serialize()),
        ),
        AztecAddress::zero(),
    )
        .expect(f"missing operation attestation")
}

pub fn issuance_nullifier(commitment: Field) -> Field {
    poseidon2_hash(
        [oxide_lib::constants::OPERATION_ISSUANCE_DOMAIN, commitment],
    )
}

pub fn publish_manifest(
    context: &mut aztec::context::PrivateContext,
    manifest: OperationManifest,
    metadata: TEEMetadata,
) {
    let digest = manifest.digest();
    let fields = manifest.serialize().concat(metadata.serialize());
    // Each chunk identifies its group and position independently of legacy metadata.
    let mut chunk = 0;
    for i in 0..fields.len() {
        if i % 12 == 0 {
            let mut payload = BoundedVec::new();
            payload.push(digest);
            payload.push(chunk);
            for j in 0..12 {
                if i + j < fields.len() {
                    payload.push(fields[i + j]);
                }
            }
            context.emit_private_log_unsafe(oxide_lib::constants::OPERATION_MANIFEST_DA_TAG, payload);
            chunk += 1;
        }
    }
}
