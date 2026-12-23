use aztec::{macros::notes::note, protocol::traits::{Deserialize, Packable, Serialize}};

/// A credential for one policy, held until `held_until` (Unix seconds). It holds nothing from the passport.
#[derive(Deserialize, Eq, Packable, Serialize)]
#[note]
pub struct CredentialNote {
    pub policy_id: u128,
    pub held_until: u64,
    /// The `ban_count` of the account when the credential was issued.
    pub ban_count: u32,
}
