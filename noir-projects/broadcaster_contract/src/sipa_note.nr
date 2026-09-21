use aztec::{macros::notes::note, protocol::traits::{Deserialize, Packable, Serialize}};

/// The generic discovery note a SIPA broadcast delivers to its recipient. The recipient re-derives the SIPA
/// address from `(implementation, intentHash, plumbing)`: `intentHash` is carried here as two big-endian u128
/// limbs, the plumbing is deployment-constant, and the `implementation` is the deposit intent for a received
/// payment (the only intent discovered through this note; self-initiated intents track locally).
///
/// `shared_secret_salt` and `resweepable` are the other constructor inputs the recipient cannot otherwise derive.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct SIPANote {
    pub shared_secret_salt: Field,
    pub resweepable: bool,
    pub intent_hash_hi: u128,
    pub intent_hash_lo: u128,
}
