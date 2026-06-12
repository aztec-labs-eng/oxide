use aztec::macros::aztec;

#[aztec]
pub contract Publisher {
    use aztec::{
        macros::{functions::{external, internal}, storage::storage},
        protocol::{address::{AztecAddress, EthAddress}, hash::sha256_to_field, traits::ToField},
    };
    use oxide_lib::content_hash::compute_stealth_recipient_hash;

    pub global CREATION_ARGS_PUBLISHING_TAG: Field =
        sha256_to_field("depositCreationArgs".as_bytes());

    #[external("private")]
    fn publish_resolution_and_create_reminder(
        recipient: AztecAddress,
        shared_secret: Field,
        recovery_address: EthAddress,
        deposit_pool: EthAddress,
        subsidy_manager: EthAddress,
    ) {
        // TODO: Add reminder note and check that this skeleton is correct.
        let recipient_hash = compute_stealth_recipient_hash(shared_secret, recipient);

        let mut creation_args_publishing = BoundedVec::new();
        creation_args_publishing.push(CREATION_ARGS_PUBLISHING_TAG);
        creation_args_publishing.extend_from_array([
            recipient_hash,
            recovery_address.to_field(),
            deposit_pool.to_field(),
            subsidy_manager.to_field(),
        ]);
        self.context.emit_private_log_vec_unsafe(
            0, // We don't use note tags
            creation_args_publishing,
        );
    }

}
