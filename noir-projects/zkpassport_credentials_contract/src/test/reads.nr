use crate::test::{create_policy, DAY, IDENTITY, issue, NAMESPACE, PERIOD, Proof, setup, T0, valid_until};
use aztec::{
    context::calls::PrivateStaticCall,
    protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::ToField},
    test::helpers::test_environment::TestEnvironment,
};

/// Calls `assert_valid_until` as an app does: statically, by address and selector.
unconstrained fn assert_valid_until(
    env: TestEnvironment,
    credentials: AztecAddress,
    user: AztecAddress,
    policy_id: u32,
    deadline: u64,
) {
    env.view_private(
        user,
        PrivateStaticCall::<_, _, ()>::new(
            credentials,
            comptime { FunctionSelector::from_signature("assert_valid_until((Field),u32,u64)") },
            "assert_valid_until",
            [user.to_field(), policy_id as Field, deadline as Field],
        ),
    );
}

/// An account with two credentials for policy 0, which end 10 and 11 days after `T0`, and one for policy 1, which
/// ends later. The credential that ends first is the first one, and the credential of policy 1 is the last one,
/// so a read without the select on the expiry, the sort or the select on the policy returns the wrong credential.
unconstrained fn setup_with_credentials() -> (TestEnvironment, AztecAddress, AztecAddress) {
    let (mut env, credentials, admin) = setup();
    create_policy(env, credentials, admin, 0, 10 * DAY, PERIOD, NAMESPACE);
    create_policy(env, credentials, admin, 1, PERIOD, PERIOD, NAMESPACE);
    let user = env.create_light_account();
    issue(env, credentials, user, 0, Proof::new(user, IDENTITY, T0));
    env.mine_block_at(T0 + DAY);
    issue(
        env,
        credentials,
        user,
        0,
        Proof::new(user, IDENTITY, T0 + DAY),
    );
    issue(
        env,
        credentials,
        user,
        1,
        Proof::new(user, IDENTITY, T0 + DAY),
    );
    (env, credentials, user)
}

#[test]
unconstrained fn the_reads_find_the_credential_of_the_policy_that_ends_last() {
    let (env, credentials, user) = setup_with_credentials();

    assert_valid_until(env, credentials, user, 0, T0 + 11 * DAY);
    assert_eq(valid_until(env, credentials, user, 0), T0 + 11 * DAY);
}

#[test(should_fail_with = "no credential through the deadline")]
unconstrained fn assert_valid_until_fails_for_a_deadline_after_the_last_expiry_of_the_policy() {
    let (env, credentials, user) = setup_with_credentials();

    assert_valid_until(env, credentials, user, 0, T0 + 11 * DAY + 1);
}
