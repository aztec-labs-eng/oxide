use aztec::{macros::notes::note, protocol::traits::{Deserialize, Packable, Serialize}};

/// A note that allows the `recipient` to re-derive SIPA and that gets emitted when a SIPA is broadcast.
///
/// The note carries the `shared_secret_salt` and the SIPA's `resweepable` flag: every other SIPA constructor arg is
/// already known or derivable by the recipient.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct SIPANote {
    pub shared_secret_salt: Field,
    pub resweepable: bool,
}
