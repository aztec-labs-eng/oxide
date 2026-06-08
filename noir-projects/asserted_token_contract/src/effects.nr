use crate::{asserted_note::{AssertedNote, note_creation_tx_hash_slot}, k1_verify::Signature};
use aztec::{
    note::{ConfirmedNote, note_metadata::NoteMetadata},
    oracle::{capsules, offchain_effect::emit_offchain_effect},
    protocol::{address::{AztecAddress, EthAddress}, traits::{Deserialize, Serialize}},
};

global NULLIFICATION_EFFECT_TYPE: u8 = 1;
global INSERTION_EFFECT_TYPE: u8 = 2;
global WITHDRAWAL_EFFECT_TYPE: u8 = 3;

#[derive(Serialize, Deserialize)]
struct NullificationEffect {
    typ: u8,
    amount: u128,
    owner: AztecAddress,
    randomness: Field,
    storage_slot: Field,
    proven_note_hash: Field,
    metadata: NoteMetadata,
    signature: Signature,
    creation_tx_hash: Field,
}

impl NullificationEffect {
    fn new(note: ConfirmedNote<AssertedNote>, creation_tx_hash: Field) -> Self {
        Self {
            typ: NULLIFICATION_EFFECT_TYPE,
            amount: note.note.amount,
            owner: note.owner,
            randomness: note.note.randomness,
            storage_slot: note.storage_slot,
            proven_note_hash: note.proven_note_hash,
            metadata: note.metadata,
            signature: note.note.signature,
            creation_tx_hash,
        }
    }
}

pub unconstrained fn emit_nullification_effect(
    contract_address: AztecAddress,
    note: ConfirmedNote<AssertedNote>,
) {
    // The capsule was written by `note_handler` keyed by the note's unique note hash
    // (see asserted_token_contract/src/delivery.nr). For a settled note, `proven_note_hash`
    // *is* the unique note hash, so we can read it back here directly.
    let creation_tx_hash: Field = capsules::load::<Field>(
        contract_address,
        note_creation_tx_hash_slot(note.proven_note_hash),
        AztecAddress::zero(),
    )
        .unwrap_or(0);
    emit_offchain_effect(NullificationEffect::new(note, creation_tx_hash));
}

#[derive(Serialize, Deserialize)]
struct InsertionEffect {
    typ: u8,
    amount: u128,
    owner: AztecAddress,
    randomness: Field,
    storage_slot: Field,
}

impl InsertionEffect {
    fn new(amount: u128, owner: AztecAddress, randomness: Field, storage_slot: Field) -> Self {
        Self { typ: INSERTION_EFFECT_TYPE, amount, owner, randomness, storage_slot }
    }
}

pub unconstrained fn emit_insertion_effect(
    amount: u128,
    owner: AztecAddress,
    randomness: Field,
    storage_slot: Field,
) {
    emit_offchain_effect(
        InsertionEffect::new(amount, owner, randomness, storage_slot),
    );
}

#[derive(Serialize, Deserialize)]
struct WithdrawalEffect {
    typ: u8,
    recipient: EthAddress,
    amount: u128,
    processor_tip: u128,
    prover_tip: u128,
    randomness: Field,
}

impl WithdrawalEffect {
    fn new(
        recipient: EthAddress,
        amount: u128,
        processor_tip: u128,
        prover_tip: u128,
        randomness: Field,
    ) -> Self {
        Self {
            typ: WITHDRAWAL_EFFECT_TYPE,
            recipient,
            amount,
            processor_tip,
            prover_tip,
            randomness,
        }
    }
}

pub unconstrained fn emit_withdrawal_effect(
    recipient: EthAddress,
    amount: u128,
    processor_tip: u128,
    prover_tip: u128,
    randomness: Field,
) {
    emit_offchain_effect(WithdrawalEffect::new(
        recipient,
        amount,
        processor_tip,
        prover_tip,
        randomness,
    ));
}
