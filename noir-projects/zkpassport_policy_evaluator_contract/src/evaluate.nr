use crate::requirements::Checks;
use aztec::{context::PrivateContext, protocol::{address::AztecAddress, traits::{Deserialize, Packable, Serialize}}};
use zkpassport_aztec_verifier::{
    constants::NULLIFIER_TYPE_NONE,
    verify::{registry_or, ServiceConfig, verify_zkpassport_proof_with_registry},
};
use zkpassport_policy_evaluator_interface::{CHECKS_FIELDS, PolicyEvaluationResult};

/// The largest age of a proof at the anchor block, in seconds.
pub(crate) global PROOF_FRESHNESS: u64 = 86400;

/// The deploy parameters of the contract.
#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct Config {
    /// Also accept proofs of zkPassport's mock documents.
    pub dev_mode: bool,
    /// The type of unique identifier that a proof must carry for a policy with the one-account rule.
    pub unique_identifier_type: u8,
    /// The registry in TXE and on a local network. The Aztec testnet and mainnet have zkPassport's registry.
    pub local_registry: AztecAddress,
}

/// Checks the proof in the capsules of `user`. It has `K` subproofs: the 3 of each proof, the bind, and one for each
/// check in `checks`.
///
/// For a policy without the one-account rule, the proof must carry no unique identifier. zkPassport makes a salted
/// identifier only with a strict face match, so such a policy can ask for no face match.
pub(crate) fn evaluate<let K: u32>(
    context: &mut PrivateContext,
    config: Config,
    user: AztecAddress,
    domain: Field,
    scope: Field,
    checks: [Field; CHECKS_FIELDS],
    enforce_uniqueness: bool,
) -> PolicyEvaluationResult {
    let checks = Checks::from_fields(checks);
    let mut service = ServiceConfig::from_domain_hash(domain).validity_period(PROOF_FRESHNESS);
    service.scope = scope;
    service.unique_identifier_type = if enforce_uniqueness {
        config.unique_identifier_type
    } else {
        NULLIFIER_TYPE_NONE
    };
    service.dev_mode = config.dev_mode;

    let registry = registry_or(context, config.local_registry);
    let verified = verify_zkpassport_proof_with_registry(
        context,
        registry,
        user,
        checks.accept_methods(service),
        checks.query::<K>(user),
    );
    // In dev mode the library accepts a mock document with no identifier.
    assert(!enforce_uniqueness | (verified.unique_identifier.value != 0), "missing unique identifier");
    PolicyEvaluationResult { nullifier: verified.unique_identifier.value, proof_date: verified.current_date }
}
