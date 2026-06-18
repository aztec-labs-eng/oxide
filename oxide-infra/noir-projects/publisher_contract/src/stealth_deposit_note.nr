use aztec::{macros::notes::note, protocol::traits::{Deserialize, Packable, Serialize}};

/// A note that gets emitted for `recipient` when a resolution is published.
///
/// The note carries only the `message_secret`: every other StealthDeposit constructor arg (recipient hash, recovery
/// address, deposit pool, subsidy manager) is already known or derivable by the recipient.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct StealthDepositNote {
    pub message_secret: Field,
}
