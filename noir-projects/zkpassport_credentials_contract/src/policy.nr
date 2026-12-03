use aztec::protocol::traits::{Deserialize, Packable, Serialize};

/// What a proof must show for a credential, and how the rule of one account per passport applies.
///
/// The checks that are the same for every policy are not policy data: the contract compiles them in.
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct Policy {
    /// How long a credential lasts, in seconds from its issuance. Never 0.
    pub duration: u64,
    /// The rule of one account per passport. When false, `issue` pushes no nullifier.
    pub enforce_uniqueness: bool,
    /// The length in seconds of each binding period, counted from the Unix epoch. 0 is one period that never ends.
    pub binding_period: u64,
    /// Policies that share the namespace and the binding period share the rule of one account per passport.
    pub identity_namespace: Field,
    /// The commitment that a proof carries for the excluded nationalities of this policy.
    pub nationality_exclusion: Field,
}
