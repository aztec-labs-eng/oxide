use aztec::{macros::notes::note, protocol::traits::{Deserialize, Packable, Serialize}};

/// A note that allows the `recipient` to re-derive SIPA and that gets emitted when a SIPA is broadcast.
///
/// Carries the `shared_secret_salt`, the SIPA's `resweepable` flag, and `registration` — the `bytes32` word the SIPA
/// create2 address commits to (`keccak256(registrationData)` for a registration SIPA, `0` for a plain deposit). That
/// full 256-bit keccak word does not fit a single BN254 `Field`, so it rides two big-endian `u128` limbs (hi/lo), the
/// way `oxide_token`'s `Signature` carries its 256-bit r/s. Every other SIPA constructor arg is already known or
/// derivable by the recipient.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct SIPANote {
    pub shared_secret_salt: Field,
    pub resweepable: bool,
    pub registration_hi: u128,
    pub registration_lo: u128,
}
