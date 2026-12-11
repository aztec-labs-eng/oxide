use aztec::protocol::{address::AztecAddress, traits::{Deserialize, Packable, Serialize}};

/// The proofs that `issue` accepts, as the deployer sets them for an environment.
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct Service {
    /// The `scope_hash` of the hostname that the wallet's zkPassport requests come from.
    pub domain: Field,
    /// Also accept proofs of zkPassport's mock documents.
    pub dev_mode: bool,
    /// The zkPassport registry in TXE and on a local network. On the Aztec testnet and mainnet, `issue` uses
    /// zkPassport's registry and ignores this one.
    pub local_registry: AztecAddress,
}
