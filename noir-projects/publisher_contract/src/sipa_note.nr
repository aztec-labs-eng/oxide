use aztec::{macros::notes::note, protocol::traits::{Deserialize, Packable, Serialize}};

/// A note that allows the `recipient` to re-derive SIPA and that gets emitted when a resolution is published.
///
/// The note carries only the `message_secret`: every other SIPA constructor arg (recipient hash, recovery address,
/// deposit pool, subsidy manager) is already known or derivable by the recipient.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct SIPANote {
    pub message_secret: Field,
}
