use aztec::protocol::{address::AztecAddress, hash::sha256_to_field, traits::ToField};

/// Oxide-specific domain separator for the stealth recipient hash. Bytes spell
/// "OXIDE_BRIDGE_V1\0" so future reviewers can eyeball the layout. Do not reuse
/// this value for any other hash in the project - that's what domain separators
/// are for.
pub global DOMAIN_MAGIC: [u8; 16] = [
    0x4f, 0x58, 0x49, 0x44, 0x45, 0x5f, 0x42, 0x52, 0x49, 0x44, 0x47, 0x45, 0x5f, 0x56, 0x31, 0x00,
];

/// The `recipientHash` the depositor passes to TEEPortal.sol must be derived from
/// this exact formula. The TS helper must be a byte-for-byte mirror of this,
/// pinned by a shared test vector.
/// Layout: DOMAIN_MAGIC(16) || message_secret(32) || recipient(32) = 80 bytes.
pub fn compute_stealth_recipient_hash(message_secret: Field, recipient: AztecAddress) -> Field {
    let secret_bytes: [u8; 32] = message_secret.to_be_bytes();
    let recipient_bytes: [u8; 32] = recipient.to_field().to_be_bytes();
    let hash_bytes = DOMAIN_MAGIC.concat(secret_bytes).concat(recipient_bytes);
    sha256_to_field(hash_bytes)
}
