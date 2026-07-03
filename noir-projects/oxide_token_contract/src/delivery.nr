use super::{
    asserted_note::{AssertedNote, note_creation_tx_hash_slot},
    effects::emit_insertion_effect,
    validation::validate_note,
};
use aztec::{
    context::PrivateContext,
    ephemeral::EphemeralArray,
    messages::{
        delivery::{do_private_message_delivery, MessageDelivery},
        discovery::private_notes::process_private_note_msg,
        encoding::MAX_MESSAGE_CONTENT_LEN,
        logs::note::{encode_private_note_message_with_msg_type_id, MAX_NOTE_PACKED_LEN},
        msg_type::custom_msg_type_id,
        processing::{MessageContext, NoteValidationRequest},
    },
    note::{note_interface::{NoteHash, NoteType}, NoteMessage},
    oracle::capsules,
    protocol::{
        address::AztecAddress,
        hash::sha256_to_field,
        traits::{Deserialize, Packable, Serialize},
    },
    utils::array::subarray,
};

global ASSERTED_NOTE_MSG_TYPE_ID: u64 = custom_msg_type_id(0);

/// Field-compatible mirror of aztec-nr's `NoteValidationRequest`, whose fields are private. The
/// discovery handler needs to read the discovered note's `packed_note`, `storage_slot` and `owner`
/// to run the token's extra TEE-signature validation; we recover them by round-tripping the request
/// through its serialization. The field layout must match `NoteValidationRequest` exactly.
#[derive(Deserialize)]
struct DiscoveredNote {
    contract_address: AztecAddress,
    owner: AztecAddress,
    storage_slot: Field,
    randomness: Field,
    note_nonce: Field,
    max_note_packed_len: Field,
    packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
    note_hash: Field,
    nullifier: Field,
    tx_hash: Field,
}

pub fn deliver_note(context: &mut PrivateContext, message: NoteMessage<AssertedNote>) {
    let new_note = message.get_new_note();

    do_private_message_delivery(
        context,
        || encode_private_note_message_with_msg_type_id(
            ASSERTED_NOTE_MSG_TYPE_ID,
            new_note.note,
            new_note.owner,
            new_note.storage_slot,
            new_note.randomness,
        ),
        Option::some(new_note.note_hash_counter),
        new_note.owner,
        MessageDelivery::onchain_constrained(),
    );

    // Safety: Offchain effects are by definition unconstrained.
    unsafe {
        emit_insertion_effect(
            new_note.note.amount,
            new_note.owner,
            new_note.note.randomness,
            new_note.storage_slot,
        )
    };
}

unconstrained fn compute_asserted_note_hash(
    packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
    owner: AztecAddress,
    storage_slot: Field,
    note_type_id: Field,
    _contract_address: AztecAddress,
    randomness: Field,
) -> Option<Field> {
    if (note_type_id == AssertedNote::get_id())
        & (packed_note.len() == <AssertedNote as Packable>::N) {
        let note = AssertedNote::unpack(subarray(packed_note.storage(), 0));
        Option::some(note.compute_note_hash(owner, storage_slot, randomness))
    } else {
        Option::none()
    }
}

unconstrained fn compute_asserted_note_nullifier(
    unique_note_hash: Field,
    packed_note: BoundedVec<Field, MAX_NOTE_PACKED_LEN>,
    owner: AztecAddress,
    _storage_slot: Field,
    note_type_id: Field,
    _contract_address: AztecAddress,
    _randomness: Field,
) -> Option<Field> {
    if (note_type_id == AssertedNote::get_id())
        & (packed_note.len() == <AssertedNote as Packable>::N) {
        let note = AssertedNote::unpack(subarray(packed_note.storage(), 0));
        note.compute_nullifier_unconstrained(owner, unique_note_hash)
    } else {
        Option::none()
    }
}

global NOTE_VALIDATION_REQUESTS_ARRAY_BASE_SLOT: Field = sha256_to_field(
    "AZTEC_NR::NOTE_VALIDATION_REQUESTS_ARRAY_BASE_SLOT".as_bytes(),
);

pub unconstrained fn note_handler(
    contract_address: AztecAddress,
    msg_type_id: u64,
    msg_metadata: u64,
    msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
    message_context: MessageContext,
    _scope: AztecAddress,
) {
    // Ignore unknown custom message kinds: a forged log must be skipped, not abort recipient sync.
    if msg_type_id == ASSERTED_NOTE_MSG_TYPE_ID {
        let discovered_notes: EphemeralArray<NoteValidationRequest> =
            EphemeralArray::at(NOTE_VALIDATION_REQUESTS_ARRAY_BASE_SLOT);
        let len_before = discovered_notes.len();

        process_private_note_msg(
            contract_address,
            message_context.tx_hash,
            message_context.unique_note_hashes_in_tx,
            message_context.first_nullifier_in_tx,
            compute_asserted_note_hash,
            compute_asserted_note_nullifier,
            msg_metadata,
            msg_content,
        );

        let notes_discovered = discovered_notes.len() - len_before;
        aztec::protocol::logging::debug_log_format(
            "Found {0} notes after processing",
            [notes_discovered as Field],
        );
        if notes_discovered > 1 {
            // Delete all, we don't allow one log discovering multiple notes.
            for _ in 0..notes_discovered {
                let _deleted = discovered_notes.pop();
            }
        } else if notes_discovered == 1 {
            // Delete, will readd if valid.
            let note_validation_request = discovered_notes.pop();

            // The request's fields are private in aztec-nr; recover them via the serialization mirror.
            let discovered = DiscoveredNote::deserialize(note_validation_request.serialize());

            let unpacked_note = AssertedNote::unpack(subarray(discovered.packed_note.storage(), 0));

            let maybe_unique_note_hash = validate_note(
                unpacked_note,
                contract_address,
                discovered.storage_slot,
                discovered.owner,
                message_context.tx_hash,
            );
            if maybe_unique_note_hash.is_some() {
                aztec::protocol::logging::debug_log("Validated note");
                discovered_notes.push(note_validation_request);

                capsules::store(
                    contract_address,
                    note_creation_tx_hash_slot(maybe_unique_note_hash.unwrap_unchecked()),
                    message_context.tx_hash,
                    AztecAddress::zero(),
                );
            }
        }
    } else {
        aztec::protocol::logging::warn_log_format(
            "Ignoring message with unknown type id {0}",
            [msg_type_id as Field],
        );
    }
}
