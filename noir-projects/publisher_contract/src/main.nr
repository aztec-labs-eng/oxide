use aztec::macros::aztec;

pub mod sipa_note;

#[aztec]
pub contract Publisher {
    use crate::sipa_note::SIPANote;
    use aztec::{
        macros::{functions::{external, internal}, storage::storage},
        messages::message_delivery::MessageDelivery,
        protocol::{address::{AztecAddress, EthAddress}, hash::sha256_to_field, traits::ToField},
        state_vars::{Owned, PrivateSet},
    };
    use oxide_lib::content_hash::compute_stealth_recipient_hash;

    // TODO(benesjan): Rename to SIPA_PUBLISHED_TAG
    pub global CREATION_ARGS_PUBLISHING_TAG: Field =
        sha256_to_field("depositCreationArgs".as_bytes());

    #[storage]
    struct Storage<Context> {
        notes: Owned<PrivateSet<SIPANote, Context>, Context>,
    }

    #[external("private")]
    fn publish_resolution(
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

        // TODO(benesjan): creation_args_publishing is a bad name because it doesn't contain only the constructor args
        let mut creation_args_publishing = BoundedVec::new();
        // TODO(benesjan): Move the tag at index 0.
        creation_args_publishing.push(CREATION_ARGS_PUBLISHING_TAG);
        creation_args_publishing.extend_from_array([
            recipient_hash,
            recovery_address.to_field(),
            deposit_pool.to_field(),
            deposit_fee_store.to_field(),
        ]);
        self.context.emit_private_log_vec_unsafe(
            0, // We don't use note tags
            creation_args_publishing,
        );
    }

}
