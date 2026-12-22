use aztec::macros::aztec;

mod evaluate;
mod requirements;
mod test;

/// Checks a zkPassport proof against the requirements of a policy, for any credentials contract. It is the counterpart
/// of `PolicyEvaluatorV2` on L1. See `requirements` for the schema and `zkpassport_policy_evaluator_interface` for the
/// functions.
///
/// It stores only its deploy parameters, and nothing changes them. The capsules of a proof go to the address of this
/// contract, in the scope of the user.
#[aztec]
pub contract ZkPassportPolicyEvaluator {
    use crate::{evaluate::{Config, evaluate}, requirements::compile};
    use aztec::{
        macros::{functions::{external, initializer, view}, storage::storage},
        protocol::address::AztecAddress,
        state_vars::PublicImmutable,
    };
    use zkpassport_aztec_verifier::constants::{NULLIFIER_TYPE_NON_SALTED, NULLIFIER_TYPE_SALTED};
    use zkpassport_policy_evaluator_interface::{
        CHECKS_FIELDS, CompiledRequirements, PolicyEvaluationResult, REQUIREMENTS_WORDS,
    };

    #[storage]
    struct Storage<Context> {
        config: PublicImmutable<Config, Context>,
    }

    /// `unique_identifier_type` is `NULLIFIER_TYPE_SALTED` or `NULLIFIER_TYPE_NON_SALTED`. See `Config`.
    #[external("public")]
    #[initializer]
    fn constructor(dev_mode: bool, unique_identifier_type: u8, local_registry: AztecAddress) {
        assert(
            (unique_identifier_type == NULLIFIER_TYPE_SALTED) | (unique_identifier_type == NULLIFIER_TYPE_NON_SALTED),
            "unknown unique identifier type",
        );
        self.storage.config.initialize(Config { dev_mode, unique_identifier_type, local_registry });
    }

    #[external("public")]
    #[view]
    fn schema_version() -> pub u32 {
        1
    }

    /// Fails unless `requirements` is valid. Returns what a credentials contract stores for the policy.
    #[external("public")]
    #[view]
    fn validate_requirements(requirements: [u128; REQUIREMENTS_WORDS]) -> pub CompiledRequirements {
        compile(requirements)
    }

    // `evaluate_N` evaluates a proof with N commitments: the bind and N - 1 checks. `validate_requirements` names the
    // function for a policy.

    #[external("private")]
    #[view]
    fn evaluate_1(
        user: AztecAddress,
        domain: Field,
        scope: Field,
        checks: [Field; CHECKS_FIELDS],
        enforce_uniqueness: bool,
    ) -> pub PolicyEvaluationResult {
        evaluate::<4>(
            self.context,
            self.storage.config.read(),
            user,
            domain,
            scope,
            checks,
            enforce_uniqueness,
        )
    }

    #[external("private")]
    #[view]
    fn evaluate_2(
        user: AztecAddress,
        domain: Field,
        scope: Field,
        checks: [Field; CHECKS_FIELDS],
        enforce_uniqueness: bool,
    ) -> pub PolicyEvaluationResult {
        evaluate::<5>(
            self.context,
            self.storage.config.read(),
            user,
            domain,
            scope,
            checks,
            enforce_uniqueness,
        )
    }

    #[external("private")]
    #[view]
    fn evaluate_3(
        user: AztecAddress,
        domain: Field,
        scope: Field,
        checks: [Field; CHECKS_FIELDS],
        enforce_uniqueness: bool,
    ) -> pub PolicyEvaluationResult {
        evaluate::<6>(
            self.context,
            self.storage.config.read(),
            user,
            domain,
            scope,
            checks,
            enforce_uniqueness,
        )
    }

    #[external("private")]
    #[view]
    fn evaluate_4(
        user: AztecAddress,
        domain: Field,
        scope: Field,
        checks: [Field; CHECKS_FIELDS],
        enforce_uniqueness: bool,
    ) -> pub PolicyEvaluationResult {
        evaluate::<7>(
            self.context,
            self.storage.config.read(),
            user,
            domain,
            scope,
            checks,
            enforce_uniqueness,
        )
    }

    #[external("private")]
    #[view]
    fn evaluate_5(
        user: AztecAddress,
        domain: Field,
        scope: Field,
        checks: [Field; CHECKS_FIELDS],
        enforce_uniqueness: bool,
    ) -> pub PolicyEvaluationResult {
        evaluate::<8>(
            self.context,
            self.storage.config.read(),
            user,
            domain,
            scope,
            checks,
            enforce_uniqueness,
        )
    }

    #[external("private")]
    #[view]
    fn evaluate_6(
        user: AztecAddress,
        domain: Field,
        scope: Field,
        checks: [Field; CHECKS_FIELDS],
        enforce_uniqueness: bool,
    ) -> pub PolicyEvaluationResult {
        evaluate::<9>(
            self.context,
            self.storage.config.read(),
            user,
            domain,
            scope,
            checks,
            enforce_uniqueness,
        )
    }
}
