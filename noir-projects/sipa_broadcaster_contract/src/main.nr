use aztec::macros::aztec;

pub mod sipa_note;

#[aztec]
pub contract SIPABroadcaster {
    use crate::sipa_note::SIPANote;
    use aztec::{
        macros::{functions::{external, internal}, storage::storage},
        messages::delivery::MessageDelivery,
        note::{constants::MAX_NOTES_PER_PAGE, note_viewer_options::NoteViewerOptions},
        protocol::{address::{AztecAddress, EthAddress}, traits::ToField},
        state_vars::{Owned, PrivateSet},
    };
    use oxide_lib::{constants::SIPA_BROADCAST_TAG, recipient_hash::compute_recipient_hash};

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
        // A note that informs the `recipient` about the existence of the SIPA contract. Unconstrained delivery is
        // sufficient here as the resolver is trusted to broadcast honestly - see the trust model in
        // engineering-design-docs/sipa.md#resolver.
        let note = SIPANote { message_secret };
        self.storage.notes.at(recipient).insert(note).deliver(
            MessageDelivery::onchain_unconstrained(),
        );

        let recipient_hash = compute_recipient_hash(message_secret, recipient);

        let mut sipa_broadcast: BoundedVec<Field, 15> = BoundedVec::new();
        sipa_broadcast.extend_from_array([
            recipient_hash,
            recovery_address.to_field(),
            deposit_pool.to_field(),
            deposit_fee_store.to_field(),
        ]);
        self.context.emit_private_log_unsafe(SIPA_BROADCAST_TAG, sipa_broadcast);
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
