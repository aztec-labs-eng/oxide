use crate::{
    test::{countries, IRN, NAMESPACE, PERIOD, PRK, setup},
    ZkPassportCredentials::{self, MAX_CREDENTIAL_DURATION, MAX_EXCLUDED_COUNTRIES},
};

// The durations are the largest that `create_policy` accepts: the maximum, and the binding period.
#[test]
unconstrained fn create_policy_stores_each_policy_under_the_next_id() {
    let (env, credentials, admin) = setup();
    let target = ZkPassportCredentials::at(credentials);
    let first = countries([PRK]);
    let second = countries([IRN, PRK]);

    env.call_public(admin, target.create_policy(0, MAX_CREDENTIAL_DURATION, true, 0, NAMESPACE, first));
    env.call_public(admin, target.create_policy(1, PERIOD, true, PERIOD, NAMESPACE, second));

    assert_eq(env.execute_utility(target.get_excluded_nationalities(0)), first);
    assert_eq(env.execute_utility(target.get_excluded_nationalities(1)), second);
}

#[test(should_fail_with = "caller is not the admin")]
unconstrained fn create_policy_fails_for_a_caller_that_is_not_the_admin() {
    let (mut env, credentials, _) = setup();
    let other = env.create_light_account();

    env.call_public(
        other,
        ZkPassportCredentials::at(credentials).create_policy(0, PERIOD, true, PERIOD, NAMESPACE, countries([PRK])),
    );
}

// A second send of the call that added policy 0.
#[test(should_fail_with = "policy id is not the next id")]
unconstrained fn create_policy_fails_for_an_id_that_is_not_the_next() {
    let (env, credentials, admin) = setup();
    let call =
        ZkPassportCredentials::at(credentials).create_policy(0, PERIOD, true, PERIOD, NAMESPACE, countries([PRK]));
    env.call_public(admin, call);
    env.call_public(admin, call);
}

// Each test below changes one argument of a policy that `create_policy` accepts.
unconstrained fn create_policy(
    duration: u64,
    enforce_uniqueness: bool,
    binding_period: u64,
    identity_namespace: Field,
    excluded: [u32; MAX_EXCLUDED_COUNTRIES],
) {
    let (env, credentials, admin) = setup();
    env.call_public(
        admin,
        ZkPassportCredentials::at(credentials).create_policy(
            0,
            duration,
            enforce_uniqueness,
            binding_period,
            identity_namespace,
            excluded,
        ),
    );
}

#[test(should_fail_with = "duration is zero")]
unconstrained fn create_policy_fails_for_a_duration_of_zero() {
    create_policy(0, true, PERIOD, NAMESPACE, countries([PRK]));
}

#[test(should_fail_with = "duration above the maximum")]
unconstrained fn create_policy_fails_for_a_duration_above_the_maximum() {
    create_policy(
        MAX_CREDENTIAL_DURATION + 1,
        true,
        0,
        NAMESPACE,
        countries([PRK]),
    );
}

#[test(should_fail_with = "duration above the binding period")]
unconstrained fn create_policy_fails_for_a_duration_above_the_binding_period() {
    create_policy(PERIOD + 1, true, PERIOD, NAMESPACE, countries([PRK]));
}

#[test(should_fail_with = "binding period without the one-account rule")]
unconstrained fn create_policy_fails_for_a_binding_period_without_the_one_account_rule() {
    create_policy(PERIOD, false, PERIOD, 0, countries([PRK]));
}

#[test(should_fail_with = "namespace without the one-account rule")]
unconstrained fn create_policy_fails_for_a_namespace_without_the_one_account_rule() {
    create_policy(PERIOD, false, 0, NAMESPACE, countries([PRK]));
}

#[test(should_fail_with = "Country list cannot start with 0")]
unconstrained fn create_policy_fails_for_no_excluded_country() {
    create_policy(PERIOD, true, PERIOD, NAMESPACE, countries([]));
}

#[test(should_fail_with = "countries not strictly ascending")]
unconstrained fn create_policy_fails_for_a_repeated_country() {
    create_policy(PERIOD, true, PERIOD, NAMESPACE, countries([PRK, PRK]));
}

// Germany's code in a passport's MRZ, "D<<"
#[test(should_fail_with = "country code not three letters A to Z")]
unconstrained fn create_policy_fails_for_a_code_that_is_not_three_letters() {
    create_policy(PERIOD, true, PERIOD, NAMESPACE, countries([0x443c3c]));
}
