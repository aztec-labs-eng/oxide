use crate::test::{DAY, IDENTITY, PERIOD, Proof, Setup, setup, setup_with_policy, T0, Terms};
use aztec::{protocol::address::AztecAddress, test::helpers::test_environment::CallPrivateOptions};
use zkpassport_policy_evaluator_interface::{PROOF_KIND_DEVICE_ATTESTED, PROOF_KIND_GOVERNMENT_SIGNED};

// The anchor block is one second before the end of the credential, the last time at which `issue` passes. The mock
// evaluator fails unless it gets the domain, the scope, the checks and the flag of the policy.
#[test]
unconstrained fn issue_stores_a_credential_that_lasts_the_duration_from_the_proof_date() {
    let s = setup();
    let mut terms = Terms::new();
    terms.duration = 5 * DAY;
    let policy_id = s.create_policy(1, terms);
    s.env.mine_block_at(T0 + 5 * DAY - 1);

    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0));

    assert_eq(s.held_until(s.user, policy_id), T0 + 5 * DAY);
}

#[test(should_fail_with = "credential expired")]
unconstrained fn issue_fails_when_the_credential_ends_at_the_anchor_block_time() {
    let s = setup();
    let mut terms = Terms::new();
    terms.duration = 5 * DAY;
    let policy_id = s.create_policy(1, terms);
    s.env.mine_block_at(T0 + 5 * DAY);

    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0));
}

// The proof is dated in the binding period after the one of the anchor block. The second account passes in that later
// period only if the first claim is in the period of the anchor block.
#[test]
unconstrained fn issue_counts_a_proof_dated_ahead_of_the_anchor_block_from_the_anchor_block_time() {
    let (s, policy_id) = setup_with_policy();
    let anchor_time = T0 + PERIOD - 10;
    s.env.mine_block_at(anchor_time);
    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0 + PERIOD + 10));
    assert_eq(s.held_until(s.user, policy_id), anchor_time + PERIOD);

    s.env.mine_block_at(T0 + PERIOD + 10);
    s.issue(s.owner, policy_id, Proof::new(IDENTITY, T0 + PERIOD + 10));
}

#[test(should_fail_with = "mock: proof made for other inputs")]
unconstrained fn issue_fails_for_a_proof_made_for_another_policy() {
    let (s, policy_id) = setup_with_policy();
    let other = s.create_policy(2, Terms::new());
    s.store_proof(s.user, other, Proof::new(IDENTITY, T0));

    s.env.call_private(s.user, s.target().issue(s.user, policy_id, PROOF_KIND_GOVERNMENT_SIGNED));
}

#[test(should_fail_with = "Trying to read from uninitialized PublicImmutable")]
unconstrained fn issue_fails_for_an_id_that_has_no_policy() {
    let (s, policy_id) = setup_with_policy();

    s.issue(s.user, policy_id + 1, Proof::new(IDENTITY, T0));
}

#[test(should_fail_with = "zero address")]
unconstrained fn issue_fails_for_the_zero_address() {
    let (s, policy_id) = setup_with_policy();

    s.env.call_private(s.user, s.target().issue(AztecAddress::zero(), policy_id, PROOF_KIND_GOVERNMENT_SIGNED));
}

#[test(should_fail_with = "missing nullifier")]
unconstrained fn issue_fails_without_an_identifier_under_the_one_account_rule() {
    let (s, policy_id) = setup_with_policy();

    s.issue(s.user, policy_id, Proof::new(0, T0));
}

#[test]
unconstrained fn issue_takes_a_proof_of_kind_2_when_the_policy_accepts_it() {
    let s = setup();
    let mut terms = Terms::new();
    terms.accepts_kind_2 = true;
    let policy_id = s.create_policy(1, terms);
    s.store_proof(s.user, policy_id, Proof::new(IDENTITY, T0));

    s.env.call_private(s.user, s.target().issue(s.user, policy_id, PROOF_KIND_DEVICE_ATTESTED));
}

#[test(should_fail_with = "proof kind not accepted by the policy")]
unconstrained fn issue_fails_for_a_kind_that_the_policy_does_not_accept() {
    let (s, policy_id) = setup_with_policy();

    s.env.call_private(s.user, s.target().issue(s.user, policy_id, PROOF_KIND_DEVICE_ATTESTED));
}

#[test(should_fail_with = "unknown proof kind")]
unconstrained fn issue_fails_for_an_unknown_kind() {
    let (s, policy_id) = setup_with_policy();

    s.env.call_private(s.user, s.target().issue(s.user, policy_id, 3));
}

/// `owner` sends `issue` for `user`, under a policy without the one-account rule. The proof is in the capsules that
/// `owner` can read.
unconstrained fn issue_from_another_account<let N: u32>(scopes: fn(Setup) -> [AztecAddress; N]) {
    let s = setup();
    let mut terms = Terms::new();
    terms.enforce_uniqueness = false;
    terms.binding_period = 0;
    let policy_id = s.create_policy(1, terms);
    let mut proof = Proof::new(IDENTITY, T0);
    proof.enforce_uniqueness = false;
    s.store_proof(s.user, policy_id, proof);

    s.env.call_private_opts(
        s.owner,
        CallPrivateOptions::new().with_additional_scopes(scopes(s)),
        s.target().issue(s.user, policy_id, PROOF_KIND_GOVERNMENT_SIGNED),
    );

    assert_eq(s.held_until(s.user, policy_id), T0 + PERIOD);
}

#[test]
unconstrained fn another_account_can_send_issue_with_the_keys_of_the_user() {
    issue_from_another_account(|s: Setup| [s.user]);
}

#[test(should_fail_with = "no scoped account has a key")]
unconstrained fn issue_fails_without_the_keys_of_the_user() {
    issue_from_another_account(|_: Setup| []);
}
