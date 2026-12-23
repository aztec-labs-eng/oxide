use crate::test::{CHECK, DAY, deploy_evaluator, DURATION, IDENTITY, METADATA_URL, Proof, Setup, setup, T0, Terms};

unconstrained fn setup_with_editable_policy() -> (Setup, u128) {
    let s = setup();
    let mut terms = Terms::new();
    terms.owner_editable = true;
    (s, s.create_policy(1, terms))
}

fn requirements(check: u128) -> [u128; 32] {
    let mut terms = Terms::new();
    terms.check = check;
    terms.requirements()
}

// The second edit keeps the first, which has no effect yet. Until the delay ends, `issue` uses the old terms.
#[test]
unconstrained fn two_edits_in_one_day_have_an_effect_together() {
    let (s, policy_id) = setup_with_editable_policy();
    s.env.call_public(s.owner, s.target().set_requirements(policy_id, requirements(CHECK + 1)));
    s.env.call_public(s.owner, s.target().set_credential_duration(policy_id, DAY));
    let old = s.env.view_public(s.target().get_policy(policy_id)).terms;
    assert_eq((old.compiled.checks[0], old.credential_duration), (CHECK as Field, DURATION));
    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0));

    let (_, since) = s.env.view_public(s.target().pending_status(policy_id));
    s.env.mine_block_at(since);

    let policy = s.env.view_public(s.target().get_policy(policy_id));
    assert_eq(policy.terms.evaluator, s.evaluator);
    assert_eq((policy.terms.compiled.checks[0], policy.terms.credential_duration), (CHECK as Field + 1, DAY));
    assert_eq(
        s.env.view_public(s.target().get_requirements(policy_id, policy.status.terms_version)),
        requirements(CHECK + 1),
    );
}

#[test]
unconstrained fn migrate_evaluator_moves_the_policy_to_the_current_evaluator() {
    let (s, policy_id) = setup_with_editable_policy();
    let new_evaluator = deploy_evaluator(s.env);
    s.env.call_public(s.admin, s.target().set_policy_evaluator(new_evaluator));
    s.env.call_public(s.owner, s.target().migrate_evaluator(policy_id, requirements(CHECK + 1)));
    let (_, since) = s.env.view_public(s.target().pending_status(policy_id));
    s.env.mine_block_at(since);

    let terms = s.env.view_public(s.target().get_policy(policy_id)).terms;
    assert_eq((terms.evaluator, terms.compiled.checks[0]), (new_evaluator, CHECK as Field + 1));
    assert_eq(terms.credential_duration, DURATION);
}

#[test(should_fail_with = "policy not editable")]
unconstrained fn an_edit_fails_for_a_policy_that_is_not_editable() {
    let s = setup();
    let policy_id = s.create_policy(1, Terms::new());
    s.env.call_public(s.owner, s.target().set_credential_duration(policy_id, DAY));
}

#[test(should_fail_with = "policy retired")]
unconstrained fn an_edit_fails_right_after_retire() {
    let (s, policy_id) = setup_with_editable_policy();
    s.env.call_public(s.owner, s.target().retire(policy_id));
    s.env.call_public(s.owner, s.target().set_credential_duration(policy_id, DAY));
}

#[test]
unconstrained fn retire_keeps_an_edit_that_has_no_effect_yet() {
    let (s, policy_id) = setup_with_editable_policy();
    s.env.call_public(s.owner, s.target().set_credential_duration(policy_id, DAY));
    s.env.call_public(s.owner, s.target().retire(policy_id));
    let (status, _) = s.env.view_public(s.target().pending_status(policy_id));
    assert_eq(status.terms_version, 1);
}

#[test]
unconstrained fn the_metadata_url_of_a_retired_policy_changes_at_once() {
    let s = setup();
    let policy_id = s.create_policy(1, Terms::new());
    s.env.call_public(s.owner, s.target().retire(policy_id));
    assert_eq(s.env.view_public(s.target().uri(policy_id)), METADATA_URL);

    s.env.call_public(s.owner, s.target().set_metadata_url(policy_id, [9, 0, 0, 0]));

    assert_eq(s.env.view_public(s.target().uri(policy_id)), [9, 0, 0, 0]);
}

// Each function of the owner, sent by the admin of the contract.
#[test(should_fail_with = "caller is not the policy owner")]
unconstrained fn set_requirements_fails_for_a_caller_that_is_not_the_owner() {
    let (s, policy_id) = setup_with_editable_policy();
    s.env.call_public(s.admin, s.target().set_requirements(policy_id, requirements(CHECK)));
}

#[test(should_fail_with = "caller is not the policy owner")]
unconstrained fn migrate_evaluator_fails_for_a_caller_that_is_not_the_owner() {
    let (s, policy_id) = setup_with_editable_policy();
    s.env.call_public(s.admin, s.target().migrate_evaluator(policy_id, requirements(CHECK)));
}

#[test(should_fail_with = "caller is not the policy owner")]
unconstrained fn set_credential_duration_fails_for_a_caller_that_is_not_the_owner() {
    let (s, policy_id) = setup_with_editable_policy();
    s.env.call_public(s.admin, s.target().set_credential_duration(policy_id, DAY));
}

#[test(should_fail_with = "caller is not the policy owner")]
unconstrained fn set_metadata_url_fails_for_a_caller_that_is_not_the_owner() {
    let (s, policy_id) = setup_with_editable_policy();
    s.env.call_public(s.admin, s.target().set_metadata_url(policy_id, METADATA_URL));
}
