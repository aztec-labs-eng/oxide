use aztec::{macros::notes::note, protocol::traits::{Deserialize, Packable, Serialize}};

/// A credential for one policy, valid until `held_until` (Unix seconds).
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct CredentialNote {
    pub policy_id: u128,
    pub held_until: u64,
}
