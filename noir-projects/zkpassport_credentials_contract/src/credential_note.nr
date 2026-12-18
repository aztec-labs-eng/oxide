use aztec::{macros::notes::note, protocol::traits::{Deserialize, Packable, Serialize}};

/// A credential for one policy, valid until `expiry` (Unix seconds). It holds nothing from the passport.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct CredentialNote {
    pub policy_id: u32,
    pub expiry: u64,
}
