use crate::{
    test::{
        countries, create_policy, DAY, IDENTITY, issue, issue_twice_in_one_transaction, NAMESPACE, PERIOD, PRK, Proof,
        pushed_nullifiers, setup, setup_with_policy, store_capsules, T0,
    },
    ZkPassportCredentials,
};
use aztec::test::helpers::test_environment::CreateAccountOptions;

// `issue` pushes the identity nullifier and the claim nullifier for a new claim. It pushes no nullifier when the
// account has the claim, or when the policy is without the rule of one account per passport. Each row is an `issue`
// of one account, in this order.
#[test]
unconstrained fn issue_pushes_nullifiers_only_for_a_new_claim() {
    let (mut env, credentials, admin) = setup();
    create_policy(env, credentials, admin, 0, PERIOD, PERIOD, NAMESPACE);
    create_policy(env, credentials, admin, 1, 10 * DAY, PERIOD, NAMESPACE);
    create_policy(env, credentials, admin, 2, PERIOD, PERIOD, NAMESPACE + 1);
    create_policy(env, credentials, admin, 3, 10 * DAY, PERIOD - 1, NAMESPACE);
    create_policy(env, credentials, admin, 4, PERIOD, 0, NAMESPACE);
    env.call_public(
        admin,
        ZkPassportCredentials::at(credentials).create_policy(5, PERIOD, false, 0, 0, countries([PRK])),
    );
    let alice = env.create_light_account();
    // Policy 3 differs from policy 0 only in the length of the binding period: the period index is the same.
    assert_eq(T0 / (PERIOD - 1), T0 / PERIOD);

    // (time, policy id, passport, new claim)
    let rows = [
        (T0, 0, IDENTITY, true), // the first claim, in the first second of a binding period
        (T0, 1, IDENTITY, false), // a policy with the same namespace and binding period
        (T0, 2, IDENTITY, true), // another namespace
        (T0, 3, IDENTITY, true), // another binding period
        (T0, 4, IDENTITY, true), // a binding period of 0
        (T0, 5, IDENTITY, false), // without the rule
        (T0, 0, IDENTITY + 1, true), // another passport
        (T0 + PERIOD - 1, 0, IDENTITY, false), // the last second of the binding period
        (T0 + PERIOD, 0, IDENTITY, true), // the next binding period
        (T0 + PERIOD, 4, IDENTITY, false), // a binding period of 0 never ends
    ];
    for row in rows {
        let (time, policy_id, identity, new_claim) = row;
        env.mine_block_at(time);
        issue(
            env,
            credentials,
            alice,
            policy_id,
            Proof::new(alice, identity, time),
        );
        assert_eq(pushed_nullifiers(), if new_claim { 2 } else { 0 });
    }
}

// The two accounts have the same keys, so only the address makes the claim of the second account another claim.
#[test(should_fail_with = "duplicate nullifiers")]
unconstrained fn another_account_fails_in_the_binding_period_of_a_claim() {
    let (mut env, credentials, admin) = setup();
    create_policy(env, credentials, admin, 0, PERIOD, PERIOD, NAMESPACE);
    let keys = CreateAccountOptions::new().with_secret(0x5ec);
    let alice = env.create_light_account_opts(keys);
    let bob = env.create_light_account_opts(keys);
    issue(env, credentials, alice, 0, Proof::new(alice, IDENTITY, T0));

    issue(env, credentials, bob, 0, Proof::new(bob, IDENTITY, T0));
}

#[test(should_fail_with = "Duplicate siloed nullifier")]
unconstrained fn another_account_fails_in_the_transaction_of_a_claim() {
    let (mut env, credentials, alice) = setup_with_policy();
    let bob = env.create_light_account();
    let sender = env.create_light_account();
    store_capsules(env, credentials, alice, Proof::new(alice, IDENTITY, T0));
    store_capsules(env, credentials, bob, Proof::new(bob, IDENTITY, T0));

    issue_twice_in_one_transaction(&mut env, credentials, sender, [alice, bob]);
}
