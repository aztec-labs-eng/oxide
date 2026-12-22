use crate::{
    policy::{compute_policy_id, policy_scope_hash, PolicyConfig, PolicyStatus},
    test::{CHECK, DAY, deploy_evaluator, IDENTITY, METADATA_URL, PERIOD, Proof, setup, setup_with_policy, T0, Terms},
    ZkPassportCredentials::MAX_CREDENTIAL_DURATION,
};
use zkpassport_policy_evaluator_interface::PROOF_KIND_GOVERNMENT_SIGNED;

// The three owner flags differ, so a swap of two of them fails.
#[test]
unconstrained fn create_policy_stores_the_policy_under_the_id_of_its_creator_and_salt() {
    let s = setup();
    let requirements = Terms::new().requirements();
    let policy_id = s.env.call_public(
        s.owner,
        s.target().create_policy(7, requirements, DAY, METADATA_URL, true, PERIOD, true, false, true),
    );
    let other = s.env.call_public(
        s.user,
        s.target().create_policy(7, requirements, DAY, METADATA_URL, false, 0, false, true, false),
    );

    assert_eq(policy_id, compute_policy_id(s.owner, 7));
    let policy = s.env.view_public(s.target().get_policy(policy_id));
    assert_eq(
        policy.config,
        PolicyConfig {
            owner: s.owner,
            scope: policy_scope_hash(policy_id),
            enforce_uniqueness: true,
            binding_period: PERIOD,
            owner_issuable: true,
            owner_bannable: false,
            owner_editable: true,
        },
    );
    assert_eq(policy.status, PolicyStatus { terms_version: 0, retired_at: 0 });
    assert_eq(policy.terms.evaluator, s.evaluator);
    assert_eq(policy.terms.compiled.checks[0], CHECK as Field);
    assert_eq(policy.terms.credential_duration, DAY);
    assert_eq(s.env.view_public(s.target().get_requirements(policy_id, 0)), requirements);
    assert_eq(s.env.view_public(s.target().uri(policy_id)), METADATA_URL);
    assert(s.env.view_public(s.target().get_policy(other)).config.owner_bannable);
}

#[test(should_fail_with = "Attempted to emit duplicate nullifier")]
unconstrained fn create_policy_fails_for_a_salt_that_the_creator_used() {
    let s = setup();
    let _ = s.create_policy(1, Terms::new());
    let mut terms = Terms::new();
    terms.duration = DAY;

    let _ = s.create_policy(1, terms);
}

// Each test below changes one argument of a policy that `create_policy` accepts.
#[test(should_fail_with = "duration is zero")]
unconstrained fn create_policy_fails_for_a_duration_of_zero() {
    let mut terms = Terms::new();
    terms.duration = 0;
    let _ = setup().create_policy(1, terms);
}

#[test]
unconstrained fn create_policy_accepts_the_maximum_duration() {
    let mut terms = Terms::new();
    terms.binding_period = 0;
    terms.duration = MAX_CREDENTIAL_DURATION;
    let _ = setup().create_policy(1, terms);
}

#[test(should_fail_with = "duration above the maximum")]
unconstrained fn create_policy_fails_for_a_duration_above_the_maximum() {
    let mut terms = Terms::new();
    terms.binding_period = 0;
    terms.duration = MAX_CREDENTIAL_DURATION + 1;
    let _ = setup().create_policy(1, terms);
}

#[test(should_fail_with = "duration above the binding period")]
unconstrained fn create_policy_fails_for_a_duration_above_the_binding_period() {
    let mut terms = Terms::new();
    terms.duration = PERIOD + 1;
    let _ = setup().create_policy(1, terms);
}

#[test(should_fail_with = "binding period without the one-account rule")]
unconstrained fn create_policy_fails_for_a_binding_period_without_the_one_account_rule() {
    let mut terms = Terms::new();
    terms.enforce_uniqueness = false;
    let _ = setup().create_policy(1, terms);
}

#[test(should_fail_with = "mock: invalid requirements")]
unconstrained fn create_policy_fails_for_requirements_that_the_evaluator_refuses() {
    let mut terms = Terms::new();
    terms.check = 0;
    let _ = setup().create_policy(1, terms);
}

// Another evaluator holds no proof, so `issue` passes only with the evaluator that the policy got when it was created.
#[test]
unconstrained fn a_new_evaluator_is_only_for_later_policies() {
    let (s, policy_id) = setup_with_policy();
    let new_evaluator = deploy_evaluator(s.env);
    s.env.call_public(s.admin, s.target().set_policy_evaluator(new_evaluator));
    let later = s.create_policy(2, Terms::new());

    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0));

    assert_eq(s.env.view_public(s.target().policy_evaluator()), new_evaluator);
    assert_eq(s.env.view_public(s.target().get_policy(later)).terms.evaluator, new_evaluator);
}

// The last second in which private functions read the old status, then the first second of the new status.
#[test]
unconstrained fn retire_has_an_effect_after_one_day_and_keeps_the_credentials() {
    let (s, policy_id) = setup_with_policy();
    s.env.mine_block_at(T0 + 10);
    s.env.call_public(s.owner, s.target().retire(policy_id));
    let (pending, since) = s.env.view_public(s.target().pending_status(policy_id));

    assert_eq(s.env.view_public(s.target().get_policy(policy_id)).status.retired_at, 0);
    assert_eq(since, pending.retired_at + DAY);
    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0));
    s.env.mine_block_at(since);

    assert_eq(s.env.view_public(s.target().get_policy(policy_id)).status, pending);
    s.env.view_private(s.user, s.target().assert_held(s.user, policy_id));
}

#[test(should_fail_with = "policy retired")]
unconstrained fn issue_fails_for_a_retired_policy() {
    let (s, policy_id) = setup_with_policy();
    s.env.call_public(s.owner, s.target().retire(policy_id));
    s.env.mine_block_at(T0 + 2 * DAY);

    s.env.call_private(s.user, s.target().issue(s.user, policy_id, PROOF_KIND_GOVERNMENT_SIGNED));
}

#[test(should_fail_with = "policy retired")]
unconstrained fn a_second_retire_fails_before_the_first_has_an_effect() {
    let (s, policy_id) = setup_with_policy();
    s.env.call_public(s.owner, s.target().retire(policy_id));
    s.env.call_public(s.owner, s.target().retire(policy_id));
}

#[test(should_fail_with = "caller is not the policy owner")]
unconstrained fn retire_fails_for_a_caller_that_is_not_the_owner() {
    let (s, policy_id) = setup_with_policy();
    s.env.call_public(s.admin, s.target().retire(policy_id));
}
