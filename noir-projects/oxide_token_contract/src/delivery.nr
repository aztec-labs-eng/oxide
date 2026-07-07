use super::{
    asserted_note::{AssertedNote, note_creation_tx_hash_slot},
    effects::emit_insertion_effect,
    validation::validate_note,
};
use aztec::{
    context::PrivateContext,
    ephemeral::EphemeralArray,
    messages::{
        discovery::{
            ComputeNoteHash, ComputeNoteNullifier, CustomMessageHandler,
            private_notes::process_private_note_msg, process_message::process_message_ciphertext,
        },
        encoding::MAX_MESSAGE_CONTENT_LEN,
        logs::note::{encode_private_note_message_with_msg_type_id, MAX_NOTE_PACKED_LEN},
        message_delivery::{do_private_message_delivery, MessageDelivery},
        msg_type::custom_msg_type_id,
        processing::{MessageContext, NoteValidationRequest},
    },
    note::{note_interface::{NoteHash, NoteType}, NoteMessage},
    oracle::capsules,
    protocol::{
        abis::private_log::PrivateLog,
        address::AztecAddress,
        blob_data::TxEffect,
        constants::{
            MAX_L2_TO_L1_MSGS_PER_TX, MAX_NOTE_HASHES_PER_TX, MAX_NULLIFIERS_PER_TX,
            MAX_PRIVATE_LOGS_PER_TX, PRIVATE_LOG_SIZE_IN_FIELDS,
        },
        hash::sha256_to_field,
        traits::{Deserialize, Empty, Hash, Packable, Serialize},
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

pub unconstrained fn note_handler(
    contract_address: AztecAddress,
    msg_type_id: u64,
    msg_metadata: u64,
    msg_content: BoundedVec<Field, MAX_MESSAGE_CONTENT_LEN>,
    message_context: MessageContextV2,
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

            let unpacked_note =
                AssertedNote::unpack(subarray(note_validation_request.packed_note.storage(), 0));

            // The enriched context carries the creation tx's effect components, so validation
            // needs no oracle fetch. Fields the checks never read stay empty.
            let mut effect = TxEffect::empty();
            effect.tx_hash = message_context.tx_hash;
            effect.note_hashes = message_context.unique_note_hashes_in_tx.storage();
            effect.nullifiers = message_context.nullifiers_in_tx.storage();
            effect.l2_to_l1_msgs = message_context.l2_to_l1_msgs_in_tx.storage();
            effect.private_logs = message_context.private_logs_in_tx.storage();

            let maybe_validated = validate_note(
                unpacked_note,
                contract_address,
                note_validation_request.storage_slot,
                note_validation_request.owner,
                effect,
            );
            if maybe_validated.is_some() {
                let (unique_note_hash, anchor_block_hash) = maybe_validated.unwrap_unchecked();
                aztec::protocol::logging::debug_log("Validated note, pending anchor check");
                // Park the candidate; sync_state batch-verifies every candidate's anchor in one
                // oracle call and only then releases the note for storage.
                let pending: EphemeralArray<PendingAnchorValidation> =
                    EphemeralArray::at(PENDING_ANCHOR_VALIDATIONS_ARRAY_BASE_SLOT);
                pending.push(
                    PendingAnchorValidation {
                        request: note_validation_request,
                        unique_note_hash,
                        anchor_block_hash,
                        tx_hash: message_context.tx_hash,
                    },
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

/// `aztec::messages::processing::MessageContext` extended with the remaining components of the
/// creation tx's effects, so `note_handler` validates notes without fetching the effect through an
/// oracle. Built by the PXE from data it already holds when collecting pending logs.
#[derive(Deserialize, Eq)]
pub struct MessageContextV2 {
    pub tx_hash: Field,
    pub unique_note_hashes_in_tx: BoundedVec<Field, MAX_NOTE_HASHES_PER_TX>,
    pub first_nullifier_in_tx: Field,
    pub nullifiers_in_tx: BoundedVec<Field, MAX_NULLIFIERS_PER_TX>,
    pub l2_to_l1_msgs_in_tx: BoundedVec<Field, MAX_L2_TO_L1_MSGS_PER_TX>,
    pub private_logs_in_tx: BoundedVec<PrivateLog, MAX_PRIVATE_LOGS_PER_TX>,
}

/// `aztec::messages::processing::PendingTaggedLog` with a `MessageContextV2`.
#[derive(Deserialize, Eq)]
pub struct PendingTaggedLogV2 {
    pub log: BoundedVec<Field, PRIVATE_LOG_SIZE_IN_FIELDS>,
    pub context: MessageContextV2,
}

/// Like `aztec_utl_getPendingTaggedLogs_v2`, plus the effect components in each log's context.
/// Served by the patched PXE from one batched tx-effect request per sync.
#[oracle(aztec_utl_getPendingTaggedLogs_v3)]
unconstrained fn get_pending_tagged_logs_v3_oracle(scope: AztecAddress) -> Field {}

/// The body of this contract's hand-written `sync_state`: the standard discovery flow, except
/// pending logs arrive with enriched contexts and the note handler is invoked with them via a
/// capturing closure. Standard (non-custom) messages are processed identically to the generated
/// `sync_state`.
pub unconstrained fn sync_state_with_enriched_context(
    contract_address: AztecAddress,
    compute_note_hash: ComputeNoteHash,
    compute_note_nullifier: ComputeNoteNullifier,
    scope: AztecAddress,
) {
    let logs: EphemeralArray<PendingTaggedLogV2> =
        EphemeralArray::at(get_pending_tagged_logs_v3_oracle(scope));
    logs.for_each(|_i, pending_tagged_log: PendingTaggedLogV2| {
        if pending_tagged_log.log.len() != 0 {
            let enriched_context = pending_tagged_log.context;
            let thin_context = MessageContext {
                tx_hash: enriched_context.tx_hash,
                unique_note_hashes_in_tx: enriched_context.unique_note_hashes_in_tx,
                first_nullifier_in_tx: enriched_context.first_nullifier_in_tx,
            };
            let handler: CustomMessageHandler<(MessageContextV2,)> = |ca, msg_type_id, msg_metadata, msg_content, _thin, sc| {
                note_handler(
                    ca,
                    msg_type_id,
                    msg_metadata,
                    msg_content,
                    enriched_context,
                    sc,
                )
            };
            process_message_ciphertext(
                contract_address,
                compute_note_hash,
                compute_note_nullifier,
                Option::some(handler),
                aztec::utils::array::subbvec(pending_tagged_log.log, 1),
                thin_context,
                scope,
            );
        }
    });
    // Batch-verify every parked candidate's anchor: one oracle round trip covers the whole sync.
    // Anchors equal to the PXE head pass by equality, since the head's archive only contains
    // strictly earlier blocks.
    let pending: EphemeralArray<PendingAnchorValidation> =
        EphemeralArray::at(PENDING_ANCHOR_VALIDATIONS_ARRAY_BASE_SLOT);
    let pending_count = pending.len();
    if pending_count != 0 {
        let head_hash = aztec::context::UtilityContext::new().block_header().hash();
        let anchors: EphemeralArray<Field> =
            EphemeralArray::at(ANCHOR_CHECK_REQUESTS_ARRAY_BASE_SLOT);
        for i in 0..pending_count {
            anchors.push(pending.get(i).anchor_block_hash);
        }
        let results: EphemeralArray<Field> = EphemeralArray::at(are_block_hashes_in_archive_oracle(
            ANCHOR_CHECK_REQUESTS_ARRAY_BASE_SLOT,
        ));
        let discovered_notes: EphemeralArray<NoteValidationRequest> =
            EphemeralArray::at(NOTE_VALIDATION_REQUESTS_ARRAY_BASE_SLOT);
        for i in 0..pending_count {
            let candidate = pending.get(i);
            if (candidate.anchor_block_hash == head_hash) | (results.get(i) == 1) {
                discovered_notes.push(candidate.request);
                capsules::store(
                    contract_address,
                    note_creation_tx_hash_slot(candidate.unique_note_hash),
                    candidate.tx_hash,
                    AztecAddress::zero(),
                );
            } else {
                aztec::protocol::logging::debug_log(
                    "Dropping note whose anchor block hash is not in the chain",
                );
            }
        }
    }

    // The generated sync_state would also process partial-note completion logs here; this token
    // never creates partial notes, and that module is private to aztec-nr.
    aztec::messages::processing::validate_and_store_enqueued_notes_and_events(scope);
}

/// A note that passed every delivery-time check except anchor-ancestry, which sync_state settles
/// for all candidates at once.
#[derive(Deserialize, Serialize)]
pub struct PendingAnchorValidation {
    pub request: NoteValidationRequest,
    pub unique_note_hash: Field,
    pub anchor_block_hash: Field,
    pub tx_hash: Field,
}

global PENDING_ANCHOR_VALIDATIONS_ARRAY_BASE_SLOT: Field = sha256_to_field(
    "OXIDE::PENDING_ANCHOR_VALIDATIONS_ARRAY_BASE_SLOT".as_bytes(),
);

global ANCHOR_CHECK_REQUESTS_ARRAY_BASE_SLOT: Field =
    sha256_to_field("OXIDE::ANCHOR_CHECK_REQUESTS_ARRAY_BASE_SLOT".as_bytes());

/// For each block hash in the ephemeral array at `request_slot`, returns (in an ephemeral result
/// array, 1/0) whether it is in the archive of the PXE's anchor block. Served by the patched PXE
/// with all membership witness lookups issued together: one round trip per sync.
#[oracle(aztec_utl_areBlockHashesInArchive_v2)]
unconstrained fn are_block_hashes_in_archive_oracle(request_slot: Field) -> Field {}
