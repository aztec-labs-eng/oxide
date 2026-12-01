use aztec::macros::aztec;

/// Issues private credentials against zkPassport proofs.
#[aztec]
pub contract ZkPassportCredentials {
    use aztec::{
        macros::{functions::{external, initializer}, storage::storage},
        protocol::address::AztecAddress,
        state_vars::PublicImmutable,
    };
    use zkpassport_aztec_verifier::{
        constants::{NULLIFIER_TYPE_SALTED, VERIFICATION_METHOD_ICAO_CHIP},
        verify::ServiceConfig,
    };

    /// The domain, scope and identifier type of every proof, so a passport has one identifier in this contract.
    /// Only chip-read documents are accepted.
    pub global SERVICE: ServiceConfig = ServiceConfig::new("zk.money")
        .scope("verified-portal")
        .unique_identifier_type(NULLIFIER_TYPE_SALTED)
        .allow_method(VERIFICATION_METHOD_ICAO_CHIP);

    #[storage]
    struct Storage<Context> {
        admin: PublicImmutable<AztecAddress, Context>,
    }

    #[external("public")]
    #[initializer]
    fn constructor(admin: AztecAddress) {
        self.storage.admin.initialize(admin);
    }
}
