use aztec::macros::aztec;

pub mod sipa_note;

#[aztec]
pub contract SIPABroadcaster {
    use crate::sipa_note::SIPANote;
    use aztec::{
        macros::{functions::{external, internal}, storage::storage},
        messages::message_delivery::MessageDelivery,
        note::{constants::MAX_NOTES_PER_PAGE, note_viewer_options::NoteViewerOptions},
        protocol::{address::{AztecAddress, EthAddress}, hash::sha256_to_field, traits::ToField},
        state_vars::{Owned, PrivateSet},
    };
    use oxide_lib::content_hash::compute_stealth_recipient_hash;

    pub global SIPA_BROADCAST_TAG: Field = sha256_to_field("depositCreationArgs".as_bytes());

    #[storage]
    struct Storage<Context> {
        notes: Owned<PrivateSet<SIPANote, Context>, Context>,
    }

    #[external("private")]
    fn broadcast_sipa(
        recipient: AztecAddress,
        message_secret: Field,
        recovery_address: EthAddress,
        deposit_pool: EthAddress,
        deposit_fee_store: EthAddress,
    ) {
        // A note that informs the `recipient` about the existence of the SIPA contract.
        let note = SIPANote { message_secret };
        self.storage.notes.at(recipient).insert(note).deliver(MessageDelivery.ONCHAIN_UNCONSTRAINED);

        let recipient_hash = compute_stealth_recipient_hash(message_secret, recipient);

        let mut sipa_broadcast = BoundedVec::new();
        // TODO(benesjan): Move the tag at index 0.
        sipa_broadcast.push(SIPA_BROADCAST_TAG);
        sipa_broadcast.extend_from_array([
            recipient_hash,
            recovery_address.to_field(),
            deposit_pool.to_field(),
            deposit_fee_store.to_field(),
        ]);
        self
            .context
            .emit_private_log_vec_unsafe(
                0, // We don't use note tags
                sipa_broadcast,
            );
    }

    #[external("utility")]
    unconstrained fn get_sipa_notes(
        recipient: AztecAddress,
        offset: u32,
    ) -> BoundedVec<SIPANote, MAX_NOTES_PER_PAGE> {
        let options = NoteViewerOptions::new().set_offset(offset);
        self.storage.notes.at(recipient).view_notes(options)
    }
}
