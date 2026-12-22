use crate::test::{DAY, IDENTITY, PERIOD, Proof, pushed_nullifiers, setup, setup_with_policy, T0, Terms};
use aztec::test::helpers::test_environment::CreateAccountOptions;

// `issue` pushes the identity nullifier and the claim nullifier for a new claim. It pushes no nullifier when the
// account has the claim, or when the policy is without the rule of one account per passport. Each row is an `issue`
// of one account, in this order.
#[test]
unconstrained fn issue_pushes_nullifiers_only_for_a_new_claim() {
    let s = setup();
    let policy = s.create_policy(1, Terms::new());
    let other = s.create_policy(2, Terms::new());
    let mut terms = Terms::new();
    terms.binding_period = 0;
    let forever = s.create_policy(3, terms);
    terms.enforce_uniqueness = false;
    let no_rule = s.create_policy(4, terms);

    // (time, policy id, passport, new claim)
    let rows = [
        (T0, policy, IDENTITY, true), // the first claim, in the first second of a binding period
        (T0, other, IDENTITY, true), // another policy
        (T0, forever, IDENTITY, true), // a binding period of 0
        (T0, no_rule, IDENTITY, false), // without the rule
        (T0, policy, IDENTITY + 1, true), // another passport
        (T0 + PERIOD - 1, policy, IDENTITY, false), // the last second of the binding period
        (T0 + PERIOD, policy, IDENTITY, true), // the next binding period
        (T0 + PERIOD, forever, IDENTITY, false), // a binding period of 0 never ends
    ];
    for row in rows {
        let (time, policy_id, identity, new_claim) = row;
        s.env.mine_block_at(time);
        let mut proof = Proof::new(identity, time);
        proof.enforce_uniqueness = policy_id != no_rule;
        s.issue(s.user, policy_id, proof);
        assert_eq(pushed_nullifiers(), if new_claim { 2 } else { 0 });
    }
}

// The two accounts have the same keys, so only the address makes the claim of the second account another claim.
#[test(should_fail_with = "duplicate nullifiers")]
unconstrained fn another_account_fails_in_the_binding_period_of_a_claim() {
    let (s, policy_id) = setup_with_policy();
    let mut env = s.env;
    let keys = CreateAccountOptions::new().with_secret(0x5ec);
    let alice = env.create_light_account_opts(keys);
    let bob = env.create_light_account_opts(keys);
    s.issue(alice, policy_id, Proof::new(IDENTITY, T0));
    env.mine_block_at(T0 + DAY);

    s.issue(bob, policy_id, Proof::new(IDENTITY, T0 + DAY));
}

#[test]
unconstrained fn the_same_account_passes_two_times_in_one_transaction() {
    let (s, policy_id) = setup_with_policy();
    s.store_proof(s.user, policy_id, Proof::new(IDENTITY, T0));

    s.issue_twice_in_one_transaction(s.owner, [s.user, s.user], policy_id);

    assert_eq(pushed_nullifiers(), 2);
}

#[test(should_fail_with = "Duplicate siloed nullifier")]
unconstrained fn another_account_fails_in_the_transaction_of_a_claim() {
    let (s, policy_id) = setup_with_policy();
    s.store_proof(s.user, policy_id, Proof::new(IDENTITY, T0));
    s.store_proof(s.owner, policy_id, Proof::new(IDENTITY, T0));

    s.issue_twice_in_one_transaction(s.admin, [s.user, s.owner], policy_id);
}
