use super::{
    asserted_note::{AssertedNote, note_creation_tx_hash_slot},
    effects::emit_insertion_effect,
    validation::validate_note,
};
use aztec::{
    context::PrivateContext,
    ephemeral::EphemeralArray,
    messages::{
        discovery::private_notes::process_private_note_msg,
        encoding::MAX_MESSAGE_CONTENT_LEN,
        logs::note::{encode_private_note_message_with_msg_type_id, MAX_NOTE_PACKED_LEN},
        message_delivery::{do_private_message_delivery, MessageDelivery},
        msg_type::custom_msg_type_id,
        processing::{MessageContext, NoteValidationRequest},
    },
    note::{note_interface::{NoteHash, NoteType}, NoteMessage},
    oracle::capsules,
    protocol::{
        address::AztecAddress,
        constants::MAX_NOTE_HASHES_PER_TX,
        hash::{
            compute_note_hash_nonce, compute_siloed_note_hash, compute_unique_note_hash,
            sha256_to_field,
        },
        traits::Packable,
    },
    utils::array::subarray,
};

global ASSERTED_NOTE_MSG_TYPE_ID: u64 = custom_msg_type_id(0);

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
        MessageDelivery.ONCHAIN_UNCONSTRAINED,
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

// Recompute a discovered note's unique note hash from data delivered with the tagged log, with no
// node RPC. Mirrors `validation.nr::fetch_unique_note_hash`, but reads the tx's note hashes from the
// message context (`unique_note_hashes_in_tx` == `TxEffect.note_hashes`) instead of a fetched tx
// effect. Returns the unique note hash only when the siloed note hash maps to exactly one note hash
// in the tx - the same guard `fetch_unique_note_hash` applies.
unconstrained fn unique_note_hash_from_context(
    siloed_note_hash: Field,
    first_nullifier_in_tx: Field,
    unique_note_hashes_in_tx: BoundedVec<Field, MAX_NOTE_HASHES_PER_TX>,
) -> Option<Field> {
    let note_hashes = unique_note_hashes_in_tx.storage();
    let mut matching_count = 0;
    let mut unique_note_hash = 0;

    for i in 0..MAX_NOTE_HASHES_PER_TX {
        let nonce_for_i = compute_note_hash_nonce(first_nullifier_in_tx, i);
        let unique_note_hash_for_i = compute_unique_note_hash(nonce_for_i, siloed_note_hash);
        if note_hashes[i] == unique_note_hash_for_i {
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

pub unconstrained fn note_handler(
    contract_address: AztecAddress,
    msg_type_id: u64,
    msg_metadata: u64,
    msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
    message_context: MessageContext,
    _scope: AztecAddress,
) {
    // Evaluate if we should delete this assertion
    assert(msg_type_id == ASSERTED_NOTE_MSG_TYPE_ID);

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

        let unpacked_note =
            AssertedNote::unpack(subarray(note_validation_request.packed_note.storage(), 0));

        // Perf: skip validate_note (3 sequential node RPCs) for a note we already validated in a
        // prior sync. The 24h log re-delivery window re-hands every recent note to this handler on
        // every sync, and re-verifying a note already in a finalized block is pure waste. We detect
        // "already validated" by the presence of its note_creation_tx_hash capsule, keyed by the
        // note's unique note hash. That capsule is written below - and only here - after a
        // successful validate_note, so its presence proves a prior successful validation of this
        // exact note and guarantees the spend-time nullification effect can still read it.
        //
        // The unique note hash is computed locally with NO node RPC (see
        // unique_note_hash_from_context), so the skip check is a few hashes plus one local capsule
        // read. Reorg safety: the key is bound to the note content + the tx's first nullifier + the
        // note's index in the tx, and a dropped/replaced creation tx is no longer delivered by the
        // canonical log scan - so a stale capsule can never cause a wrongful skip.
        let inner_note_hash = unpacked_note.compute_note_hash(
            note_validation_request.owner,
            note_validation_request.storage_slot,
            unpacked_note.randomness,
        );
        let siloed_note_hash = compute_siloed_note_hash(contract_address, inner_note_hash);
        let maybe_known_unique_note_hash = unique_note_hash_from_context(
            siloed_note_hash,
            message_context.first_nullifier_in_tx,
            message_context.unique_note_hashes_in_tx,
        );

        let mut already_validated = false;
        if maybe_known_unique_note_hash.is_some() {
            let known_creation_tx_hash = capsules::load::<Field>(
                contract_address,
                note_creation_tx_hash_slot(maybe_known_unique_note_hash.unwrap_unchecked()),
                AztecAddress::zero(),
            );
            already_validated = known_creation_tx_hash.is_some();
        }

        if already_validated {
            // Already validated and stored in a prior sync; its capsule is present, so re-enqueue
            // the note without paying validate_note's RPCs again.
            aztec::protocol::logging::debug_log("Skipped already-validated note");
            discovered_notes.push(note_validation_request);
        } else {
            let maybe_unique_note_hash = validate_note(
                unpacked_note,
                contract_address,
                note_validation_request.storage_slot,
                note_validation_request.owner,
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
    }
}
