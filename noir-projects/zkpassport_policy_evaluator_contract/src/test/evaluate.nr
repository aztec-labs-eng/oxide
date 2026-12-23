use crate::{
    evaluate::PROOF_FRESHNESS,
    requirements::{METHODS_ICAO_CHIP, METHODS_TIER_1, METHODS_UIDAI_AADHAAR},
    test::Requirements,
    ZkPassportPolicyEvaluator,
};
use aztec::{
    context::calls::PrivateStaticCall,
    oracle::capsules,
    protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::ToField},
    test::helpers::test_environment::TestEnvironment,
};
use zkpassport::{
    app_attest::{APPLE_ROOT_KEY_HASH, IOS_APP_ID_HASH},
    commitments::{
        age_commitment, bind_commitment, face_match_commitment, nationality_exclusion_commitment,
        nationality_inclusion_commitment, sanctions_commitment,
    },
    constants::{
        APP_ATTEST_ENV_PRODUCTION, FACE_MATCH_CAPSULE_SLOT, FACE_MATCH_MODE_REGULAR, FACE_MATCH_MODE_STRICT,
        NULLIFIER_TYPE_NON_SALTED, NULLIFIER_TYPE_NONE, NULLIFIER_TYPE_SALTED, NULLIFIER_TYPE_SALTED_MOCK,
        PROOF_CAPSULE_SLOT, PROOF_FIELDS, SANCTIONS_CAPSULE_SLOT, VERIFICATION_METHOD_ICAO_CHIP,
        VERIFICATION_METHOD_UIDAI_AADHAAR, VK_FIELDS,
    },
    fixtures::{
        proof::{
            AGE_FIXTURE_BLOB, AGE_FIXTURE_CERT_ROOT, AGE_FIXTURE_CIRCUIT_ROOT, AGE_FIXTURE_CIRCUIT_VERSION,
            AGE_FIXTURE_VK_HASH,
        },
        txe::TXE_CHAIN_ID,
    },
};
use zkpassport_policy_evaluator_interface::{CompiledRequirements, PolicyEvaluationResult};
use zkpassport_registry_contract::{
    local_network_registry::{
        deploy_local_network_registry, LOCAL_NETWORK_REGISTRY_ADDRESS, LOCAL_NETWORK_REGISTRY_ADMIN,
        LOCAL_NETWORK_REGISTRY_OPERATOR, seed_local_network_registry,
    },
    types::REGISTRY_SANCTIONS,
    ZKPassportRegistry,
};

/// 2050-01-01. Each test starts at this time.
global T0: u64 = 2524608000;

global DOMAIN: Field = 0xd0;
global SCOPE: Field = 0x5c;
global IDENTITY: Field = 0x1d;
global SANCTIONS_ROOT: Field = 0x5a5a;
global OPRF_PK_HASH: Field = 0x6f707266;

global PUBLIC_INPUTS_START: u32 = VK_FIELDS + PROOF_FIELDS;

/// The public inputs of a zkPassport proof, without those that no test changes.
struct Proof<let N: u32> {
    date: u64,
    domain: Field,
    scope: Field,
    checks: [Field; N],
    bound_to: AztecAddress,
    nullifier_type: u8,
    identity: Field,
    method: Field,
}

impl<let N: u32> Proof<N> {
    /// A proof of `checks`, given as commitments, that an evaluator accepts for `user`.
    fn new(user: AztecAddress, checks: [Field; N]) -> Self {
        Proof {
            date: T0,
            domain: DOMAIN,
            scope: SCOPE,
            checks,
            bound_to: user,
            nullifier_type: NULLIFIER_TYPE_SALTED,
            identity: IDENTITY,
            method: VERIFICATION_METHOD_ICAO_CHIP,
        }
    }

    /// The vk and the proof of the age fixture, then these public inputs and the fixture's circuits version.
    fn capsule(self) -> [Field; PUBLIC_INPUTS_START + N + 11] {
        let bind = bind_commitment(
            Option::some(self.bound_to.to_field()),
            TXE_CHAIN_ID,
            Option::none(),
        );
        let mut vk_and_proof = [0; PUBLIC_INPUTS_START];
        for i in 0..PUBLIC_INPUTS_START {
            vk_and_proof[i] = AGE_FIXTURE_BLOB[i];
        }
        vk_and_proof
            .concat([AGE_FIXTURE_CERT_ROOT, AGE_FIXTURE_CIRCUIT_ROOT, self.date as Field, self.domain, self.scope, bind]
                )
            .concat(self.checks)
            .concat([
                self.nullifier_type as Field,
                self.identity,
                OPRF_PK_HASH,
                self.method,
                AGE_FIXTURE_CIRCUIT_VERSION,
            ])
    }
}

/// The local network registry with what the proofs need, an evaluator, and a user. The time is `T0`.
unconstrained fn setup(dev_mode: bool) -> (TestEnvironment, AztecAddress, AztecAddress) {
    let mut env = TestEnvironment::new();
    let _ = deploy_local_network_registry(&mut env, "@zkpassport_registry_contract/ZKPassportRegistry");
    seed_local_network_registry(
        &mut env,
        AGE_FIXTURE_CIRCUIT_VERSION,
        AGE_FIXTURE_CERT_ROOT,
        AGE_FIXTURE_CIRCUIT_ROOT,
        AGE_FIXTURE_VK_HASH,
        T0,
    );
    let registry = ZKPassportRegistry::at(LOCAL_NETWORK_REGISTRY_ADDRESS);
    env.call_public(LOCAL_NETWORK_REGISTRY_OPERATOR, registry.update_root(REGISTRY_SANCTIONS, SANCTIONS_ROOT, 0, T0));
    env.call_public(LOCAL_NETWORK_REGISTRY_ADMIN, registry.set_oprf_pk_hash(OPRF_PK_HASH));
    env.mine_block_at(T0);

    let user = env.create_light_account();
    let evaluator = deploy(env, user, dev_mode, NULLIFIER_TYPE_SALTED);
    (env, evaluator, user)
}

unconstrained fn deploy(
    env: TestEnvironment,
    deployer: AztecAddress,
    dev_mode: bool,
    unique_identifier_type: u8,
) -> AztecAddress {
    let mut env = env;
    env.deploy("ZkPassportPolicyEvaluator").with_public_initializer(
        deployer,
        ZkPassportPolicyEvaluator::interface().constructor(
            dev_mode,
            unique_identifier_type,
            LOCAL_NETWORK_REGISTRY_ADDRESS,
        ),
    )
}

/// Evaluates `proof` against `requirements`, as a credentials contract does: with what `validate_requirements`
/// returns, and by selector.
unconstrained fn evaluate<let I: u32, let X: u32, let N: u32>(
    env: TestEnvironment,
    evaluator: AztecAddress,
    user: AztecAddress,
    requirements: Requirements<I, X>,
    proof: Proof<N>,
) -> PolicyEvaluationResult {
    evaluate_with_rule(env, evaluator, user, requirements, proof, true)
}

/// `evaluate` for a policy with or without the one-account rule.
unconstrained fn evaluate_with_rule<let I: u32, let X: u32, let N: u32>(
    env: TestEnvironment,
    evaluator: AztecAddress,
    user: AztecAddress,
    requirements: Requirements<I, X>,
    proof: Proof<N>,
    enforce_uniqueness: bool,
) -> PolicyEvaluationResult {
    let compiled: CompiledRequirements =
        env.view_public(ZkPassportPolicyEvaluator::at(evaluator).validate_requirements(requirements.pack()));
    assert_eq(compiled.selectors[1], 0);

    env.utility_context_at(evaluator, |_| {
        capsules::store(evaluator, PROOF_CAPSULE_SLOT, proof.capsule(), user);
        capsules::store(evaluator, SANCTIONS_CAPSULE_SLOT, SANCTIONS_ROOT, user);
        capsules::store(
            evaluator,
            FACE_MATCH_CAPSULE_SLOT,
            [
                APPLE_ROOT_KEY_HASH,
                APP_ATTEST_ENV_PRODUCTION as Field,
                IOS_APP_ID_HASH,
                0,
                requirements.face_match as Field,
                0,
            ],
            user,
        );
    });
    env.view_private(
        user,
        PrivateStaticCall::<_, _, PolicyEvaluationResult>::new(
            evaluator,
            FunctionSelector::from_u32(compiled.selectors[0]),
            "evaluate",
            [user.to_field(), DOMAIN, SCOPE].concat(compiled.checks).concat([enforce_uniqueness as Field]),
        ),
    )
}

fn face_match(mode: u8) -> Field {
    face_match_commitment(
        APPLE_ROOT_KEY_HASH,
        APP_ATTEST_ENV_PRODUCTION,
        IOS_APP_ID_HASH,
        0,
        mode,
        0,
    )
}

/// Requirements of an age of 18, and a proof of it. The tests of a rejected proof change one of the two.
fn adult(user: AztecAddress) -> (Requirements<0, 0>, Proof<1>) {
    (
        Requirements { age_min: 18, sanctions: 0, face_match: 0, methods: 0, included: [], excluded: [] },
        Proof::new(user, [age_commitment(18, 0)]),
    )
}

// One policy for each proof length, with each mode of each check in at least one of them.
#[test]
unconstrained fn a_proof_of_the_checks_of_a_policy_passes_for_each_number_of_checks() {
    let (env, evaluator, user) = setup(false);
    let expected = PolicyEvaluationResult { nullifier: IDENTITY, proof_date: T0 };

    let no_check = Requirements { age_min: 0, sanctions: 0, face_match: 0, methods: 0, included: [], excluded: [] };
    assert_eq(evaluate(env, evaluator, user, no_check, Proof::new(user, [])), expected);

    let (requirements, proof) = adult(user);
    assert_eq(evaluate(env, evaluator, user, requirements, proof), expected);

    let age_and_inclusion = Requirements {
        age_min: 21,
        sanctions: 0,
        face_match: 0,
        methods: METHODS_TIER_1,
        included: ["DEU", "FRA"],
        excluded: [],
    };
    let checks = [age_commitment(21, 0), nationality_inclusion_commitment(["DEU", "FRA"])];
    assert_eq(
        evaluate(
            env,
            evaluator,
            user,
            age_and_inclusion,
            Proof::new(user, checks),
        ),
        expected,
    );

    let strict = Requirements {
        age_min: 0,
        sanctions: 2,
        face_match: FACE_MATCH_MODE_STRICT,
        methods: METHODS_ICAO_CHIP,
        included: [],
        excluded: ["IRN", "PRK"],
    };
    let checks = [
        sanctions_commitment(SANCTIONS_ROOT, true),
        face_match(FACE_MATCH_MODE_STRICT),
        nationality_exclusion_commitment(["PRK", "IRN"]),
    ];
    assert_eq(evaluate(env, evaluator, user, strict, Proof::new(user, checks)), expected);

    let lenient = Requirements {
        age_min: 18,
        sanctions: 1,
        face_match: FACE_MATCH_MODE_REGULAR,
        methods: 0,
        included: [],
        excluded: ["PRK"],
    };
    let checks = [
        age_commitment(18, 0),
        sanctions_commitment(SANCTIONS_ROOT, false),
        face_match(FACE_MATCH_MODE_REGULAR),
        nationality_exclusion_commitment(["PRK"]),
    ];
    assert_eq(evaluate(env, evaluator, user, lenient, Proof::new(user, checks)), expected);

    let every_check = Requirements {
        age_min: 18,
        sanctions: 2,
        face_match: FACE_MATCH_MODE_STRICT,
        methods: 0,
        included: ["DEU"],
        excluded: ["IRN", "PRK"],
    };
    let checks = [
        age_commitment(18, 0),
        sanctions_commitment(SANCTIONS_ROOT, true),
        face_match(FACE_MATCH_MODE_STRICT),
        nationality_inclusion_commitment(["DEU"]),
        nationality_exclusion_commitment(["PRK", "IRN"]),
    ];
    assert_eq(evaluate(env, evaluator, user, every_check, Proof::new(user, checks)), expected);
}

#[test(should_fail_with = "param commitment mismatch")]
unconstrained fn a_proof_of_another_check_fails() {
    let (env, evaluator, user) = setup(false);
    let (requirements, mut proof) = adult(user);
    proof.checks = [age_commitment(17, 0)];

    let _ = evaluate(env, evaluator, user, requirements, proof);
}

#[test(should_fail_with = "param commitment mismatch")]
unconstrained fn a_proof_bound_to_another_account_fails() {
    let (mut env, evaluator, user) = setup(false);
    let (requirements, mut proof) = adult(user);
    proof.bound_to = env.create_light_account();

    let _ = evaluate(env, evaluator, user, requirements, proof);
}

#[test(should_fail_with = "wrong service domain")]
unconstrained fn a_proof_for_another_domain_fails() {
    let (env, evaluator, user) = setup(false);
    let (requirements, mut proof) = adult(user);
    proof.domain += 1;

    let _ = evaluate(env, evaluator, user, requirements, proof);
}

#[test(should_fail_with = "wrong service scope")]
unconstrained fn a_proof_for_another_scope_fails() {
    let (env, evaluator, user) = setup(false);
    let (requirements, mut proof) = adult(user);
    proof.scope += 1;

    let _ = evaluate(env, evaluator, user, requirements, proof);
}

#[test]
unconstrained fn a_proof_passes_until_it_is_one_day_old() {
    let (env, evaluator, user) = setup(false);
    let (requirements, proof) = adult(user);
    env.mine_block_at(T0 + PROOF_FRESHNESS - 1);

    let _ = evaluate(env, evaluator, user, requirements, proof);
}

#[test(should_fail_with = "proof too old")]
unconstrained fn a_proof_that_is_one_day_old_fails() {
    let (env, evaluator, user) = setup(false);
    let (requirements, proof) = adult(user);
    env.mine_block_at(T0 + PROOF_FRESHNESS);

    let _ = evaluate(env, evaluator, user, requirements, proof);
}

#[test(should_fail_with = "verification method not allowed")]
unconstrained fn an_aadhaar_fails_under_a_policy_for_chips() {
    let (env, evaluator, user) = setup(false);
    let (mut requirements, mut proof) = adult(user);
    requirements.methods = METHODS_ICAO_CHIP;
    proof.method = VERIFICATION_METHOD_UIDAI_AADHAAR;

    let _ = evaluate(env, evaluator, user, requirements, proof);
}

#[test]
unconstrained fn an_aadhaar_passes_under_a_policy_for_aadhaars() {
    let (env, evaluator, user) = setup(false);
    let requirements = Requirements {
        age_min: 0,
        sanctions: 0,
        face_match: FACE_MATCH_MODE_STRICT,
        methods: METHODS_UIDAI_AADHAAR,
        included: [],
        excluded: [],
    };
    let mut proof = Proof::new(user, [face_match(FACE_MATCH_MODE_STRICT)]);
    proof.method = VERIFICATION_METHOD_UIDAI_AADHAAR;

    let _ = evaluate(env, evaluator, user, requirements, proof);
}

#[test(should_fail_with = "wrong unique identifier type")]
unconstrained fn a_proof_with_another_type_of_identifier_fails() {
    let (env, evaluator, user) = setup(false);
    let (requirements, mut proof) = adult(user);
    proof.nullifier_type = NULLIFIER_TYPE_NON_SALTED;

    let _ = evaluate(env, evaluator, user, requirements, proof);
}

#[test]
unconstrained fn a_policy_without_the_one_account_rule_takes_a_proof_with_no_identifier() {
    let (env, evaluator, user) = setup(false);
    let (requirements, mut proof) = adult(user);
    proof.nullifier_type = NULLIFIER_TYPE_NONE;
    proof.identity = 0;

    let result = evaluate_with_rule(env, evaluator, user, requirements, proof, false);
    assert_eq(result, PolicyEvaluationResult { nullifier: 0, proof_date: T0 });
}

#[test(should_fail_with = "nullifier type requires dev mode")]
unconstrained fn a_proof_of_a_mock_document_fails_without_dev_mode() {
    let (env, evaluator, user) = setup(false);
    let (requirements, mut proof) = adult(user);
    proof.nullifier_type = NULLIFIER_TYPE_SALTED_MOCK;

    let _ = evaluate(env, evaluator, user, requirements, proof);
}

#[test]
unconstrained fn a_proof_of_a_mock_document_passes_in_dev_mode() {
    let (env, evaluator, user) = setup(true);
    let (requirements, mut proof) = adult(user);
    proof.nullifier_type = NULLIFIER_TYPE_SALTED_MOCK;

    let _ = evaluate(env, evaluator, user, requirements, proof);
}

#[test(should_fail_with = "missing unique identifier")]
unconstrained fn a_mock_document_with_no_identifier_fails_in_dev_mode() {
    let (env, evaluator, user) = setup(true);
    let (requirements, mut proof) = adult(user);
    proof.nullifier_type = NULLIFIER_TYPE_SALTED_MOCK;
    proof.identity = 0;

    let _ = evaluate(env, evaluator, user, requirements, proof);
}

#[test(should_fail_with = "unknown unique identifier type")]
unconstrained fn an_evaluator_for_proofs_with_no_identifier_does_not_deploy() {
    let mut env = TestEnvironment::new();
    let deployer = env.create_light_account();

    let _ = deploy(env, deployer, false, NULLIFIER_TYPE_NONE);
}
