use aztec::protocol::traits::{Deserialize, Packable, Serialize};

/// The proofs that `issue` accepts, as the deployer sets them for an environment.
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct Service {
    /// The `scope_hash` of the hostname that the wallet's zkPassport requests come from.
    pub domain: Field,
    /// Also accept proofs of zkPassport's mock documents.
    pub dev_mode: bool,
}
