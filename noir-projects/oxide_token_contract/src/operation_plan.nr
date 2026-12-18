use crate::{
    asserted_note::AssertedNote,
    attested_operation::OperationIntent,
    effects::{emit_deposit_effect, emit_insertion_effect, emit_nullification_effect, emit_withdrawal_effect},
    hardened_note::HardenedNote,
};
use aztec::{
    context::UtilityContext,
    note::{
        ConfirmedNote,
        HintedNote,
        note_getter_options::{NoteStatus, PropertySelector, SortOrder},
        note_interface::{NoteHash, NoteProperties, NoteType},
    },
    protocol::{
        address::AztecAddress,
        constants::MAX_NOTE_HASH_READ_REQUESTS_PER_CALL,
        hash::{compute_siloed_note_hash, compute_unique_note_hash},
        traits::Packable,
    },
};

unconstrained fn selected<Note>(
    owner: AztecAddress,
    slot: Field,
    property: PropertySelector<u128>,
) -> [Option<HintedNote<Note>>; MAX_NOTE_HASH_READ_REQUESTS_PER_CALL]
where
    Note: NoteType + Packable,
{
    aztec::oracle::notes::get_notes(
        Option::some(owner),
        slot,
        0,
        [0],
        [0],
        [0],
        [0],
        [0],
        [property.index],
        [property.offset],
        [property.length],
        [SortOrder.DESC],
        2,
        0,
        NoteStatus.ACTIVE,
    )
}

unconstrained fn confirmed<Note>(hint: HintedNote<Note>) -> ConfirmedNote<Note>
where
    Note: NoteHash,
{
    assert(hint.metadata.is_settled(), "pending operation input");
    let inner = hint.note.compute_note_hash(hint.owner, hint.storage_slot, hint.randomness);
    ConfirmedNote {
        note: hint.note,
        contract_address: hint.contract_address,
        owner: hint.owner,
        randomness: hint.randomness,
        storage_slot: hint.storage_slot,
        metadata: hint.metadata,
        proven_note_hash: compute_unique_note_hash(
            hint.metadata.to_settled().note_nonce(),
            compute_siloed_note_hash(hint.contract_address, inner),
        ),
    }
}

pub unconstrained fn prepare(
    context: UtilityContext,
    intent: OperationIntent,
    output_randomness: [Field; 2],
    withdrawal_randomness: Field,
) {
    let token = context.this_address();
    let immutables = crate::immutables::get_immutables(token);
    intent.validate(immutables.max_note_amount);
    let mut total: u128 = 0;
    let mut count = 0;
    let notes = crate::hardened_note::preprocess_notes_min_sum(
        selected::<HardenedNote>(
            intent.from,
            oxide_lib::constants::HARDENED_BALANCES_STORAGE_SLOT,
            HardenedNote::properties().amount,
        ),
        intent.amount,
    );
    for i in 0..notes.len() {
        if notes[i].is_some() {
            let note = confirmed(notes[i].unwrap_unchecked());
            total += note.note.amount;
            count += 1;
            crate::hardened_note::emit_nullification_effect(token, note);
        }
    }
    let missing = if total < intent.amount {
        intent.amount - total
    } else {
        0
    };
    let notes = crate::balance::preprocess_notes_min_sum(
        selected::<AssertedNote>(
            intent.from,
            oxide_lib::constants::BALANCES_STORAGE_SLOT,
            AssertedNote::properties().amount,
        ),
        missing,
    );
    for i in 0..notes.len() {
        if notes[i].is_some() {
            let note = confirmed(notes[i].unwrap_unchecked());
            total += note.note.amount;
            count += 1;
            emit_nullification_effect(token, note);
        }
    }
    assert(count <= 2, "too many operation note inputs");
    let missing = if total < intent.amount {
        intent.amount - total
    } else {
        0
    };
    let deposits = crate::deposits::next_deposits(token, intent.from, missing, 2);
    for i in 0..deposits.len() {
        let deposit = deposits.get_unchecked(i);
        total += deposit.amount;
        emit_deposit_effect(
            intent.from,
            deposit.amount,
            deposit.shared_secret_salt,
            deposit.inbox_index,
            deposit.message_hash,
        );
    }
    assert(total >= intent.amount, "bounded operation balance too low");
    let change = total - intent.amount;
    assert(change <= immutables.max_note_amount, "change exceeds max note amount");
    let slot = oxide_lib::constants::HARDENED_BALANCES_STORAGE_SLOT;
    let mut output_index = 0;
    if !intent.withdraw {
        emit_insertion_effect(intent.amount, intent.to, output_randomness[0], slot);
        output_index = 1;
    }
    if change > 0 {
        emit_insertion_effect(change, intent.from, output_randomness[output_index], slot);
    }
    if intent.withdraw {
        emit_withdrawal_effect(
            intent.executor,
            intent.user_payload_hash,
            intent.amount,
            intent.prover_tip,
            withdrawal_randomness,
        );
    }
}
