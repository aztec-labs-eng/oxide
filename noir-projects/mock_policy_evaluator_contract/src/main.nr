use aztec::macros::aztec;

/// A policy evaluator for the TXE tests of `zkpassport_credentials_contract`, as `MockResultEvaluator` on L1. It is not
/// deployed on a network.
///
/// Its proof is a capsule: the result to return, then the domain, the scope, the first check and the
/// `enforce_uniqueness` that the proof is made for. The first word of the requirements is the first check, and must not
/// be 0. The second word is not 0 when the policy also accepts proofs of kind 2.
#[aztec]
pub contract MockPolicyEvaluator {
    use aztec::{
        macros::functions::{external, view},
        oracle::capsules,
        protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::ToField},
    };
    use zkpassport_policy_evaluator_interface::{
        CHECKS_FIELDS, CompiledRequirements, PolicyEvaluationResult, REQUIREMENTS_WORDS,
    };

    /// The capsule slot of the proof.
    pub global PROOF_SLOT: Field = 1;

    #[external("public")]
    #[view]
    fn validate_requirements(requirements: [u128; REQUIREMENTS_WORDS]) -> pub CompiledRequirements {
        assert(requirements[0] != 0, "mock: invalid requirements");
        let selector = comptime { FunctionSelector::from_signature("evaluate((Field),Field,Field,[Field;8],bool)") }
            .to_field() as u32;
        let mut checks = [0; CHECKS_FIELDS];
        checks[0] = requirements[0] as Field;
        CompiledRequirements { selectors: [selector, if requirements[1] == 0 { 0 } else { selector }], checks }
    }

    #[external("private")]
    #[view]
    fn evaluate(
        user: AztecAddress,
        domain: Field,
        scope: Field,
        checks: [Field; CHECKS_FIELDS],
        enforce_uniqueness: bool,
    ) -> pub PolicyEvaluationResult {
        // Safety: a mock proves nothing.
        let proof: [Field; 6] = unsafe { capsules::load(self.address, PROOF_SLOT, user).expect(f"mock: no proof") };
        assert_eq(
            [proof[2], proof[3], proof[4], proof[5]],
            [domain, scope, checks[0], enforce_uniqueness as Field],
            "mock: proof made for other inputs",
        );
        PolicyEvaluationResult { nullifier: proof[0], proof_date: proof[1] as u64 }
    }
}
