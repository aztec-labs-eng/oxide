use aztec::{
    messages::delivery::handshake::{AppSiloedHandshakeSecrets, GET_APP_SILOED_SECRETS_SELECTOR},
    oracle::{
        call_utility_function::call_utility_function, get_membership_witness::get_maybe_block_hash_membership_witness,
    },
    protocol::{abis::block_header::BlockHeader, address::AztecAddress, traits::{Deserialize, ToField}},
    standard_addresses::STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
};

/// The shared secret, siloed to the calling contract, of the handshake the standard registry holds from `sender` to
/// `recipient`, or none where the pair has never handshaked. It is the secret this contract's messages from `sender`
/// to `recipient` are tagged with, so a wallet holding it can find those messages again by tag. The registry silos to
/// its caller, so this reads the token's own secret.
pub unconstrained fn registry_handshake_secret(sender: AztecAddress, recipient: AztecAddress) -> Option<Field> {
    let secrets: Option<AppSiloedHandshakeSecrets> = Deserialize::deserialize(call_utility_function(
        STANDARD_HANDSHAKE_REGISTRY_ADDRESS,
        GET_APP_SILOED_SECRETS_SELECTOR,
        [sender.to_field(), recipient.to_field()],
    ));
    secrets.map(|s: AppSiloedHandshakeSecrets| s.shared)
}

/// Returns whether `block_hash` is present in the archive tree anchored at `anchor_block_header`.
pub unconstrained fn is_block_in_archive(anchor_block_header: BlockHeader, block_hash: Field) -> bool {
    get_maybe_block_hash_membership_witness(anchor_block_header, block_hash).is_some()
}
