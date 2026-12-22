//! The interface between a credentials contract and the evaluator of a policy, as `IPolicyEvaluator` is on L1.
//!
//! An evaluator owns the schema of the requirements and the proof check. A credentials contract stores the
//! requirements and what they compile to, and knows the meaning of neither. An evaluator has these functions:
//!
//! - public view `validate_requirements(requirements: [u128; 32]) -> CompiledRequirements`. It fails for requirements
//!   that are not valid in its schema.
//! - private views that `CompiledRequirements.selectors` names, each with the signature
//!   `(user: AztecAddress, domain: Field, scope: Field, checks: [Field; 8], enforce_uniqueness: bool)
//!   -> PolicyEvaluationResult`. Each fails unless a proof in the capsules of `user` satisfies `checks`, is made for
//!   `domain` and `scope`, and is bound to `user` and to this network.
//! - public view `schema_version() -> u32`.

use aztec::protocol::traits::{Deserialize, Packable, Serialize};

/// The number of words of the requirements of a policy.
pub global REQUIREMENTS_WORDS: u32 = 32;

/// The number of fields that the requirements of a policy compile to.
pub global CHECKS_FIELDS: u32 = 8;

/// The kinds of proof, as an index into `CompiledRequirements.selectors` plus 1: an ID that its issuer signed, and an
/// ID that the camera of zkPassport's app read.
pub global PROOF_KIND_GOVERNMENT_SIGNED: u8 = 1;
pub global PROOF_KIND_DEVICE_ATTESTED: u8 = 2;

#[derive(Deserialize, Eq, Packable, Serialize)]
pub struct CompiledRequirements {
    /// The function that evaluates each kind of proof. The number of checks fixes the length of a proof's public
    /// inputs, so an evaluator has one function for each number. 0 when the policy does not accept the kind.
    pub selectors: [u32; 2],
    /// What the function checks a proof against.
    pub checks: [Field; CHECKS_FIELDS],
}

#[derive(Deserialize, Eq, Serialize)]
pub struct PolicyEvaluationResult {
    /// The identifier of the document's holder for the domain and the scope.
    pub nullifier: Field,
    /// The date of the proof, in Unix seconds. It can be after the time of the anchor block.
    pub proof_date: u64,
}
