use crate::StubCredentials;
use aztec::test::helpers::test_environment::TestEnvironment;

// The lower expiry is issued first, so a read without the sort returns it. The note of another policy has the latest
// expiry, so a read without the policy select returns it.
#[test]
unconstrained fn valid_until_returns_the_latest_expiry_of_the_policy_or_zero() {
    let mut env = TestEnvironment::new();
    let user = env.create_light_account();
    let stub = env.deploy("StubCredentials").without_initializer();

    assert_eq(env.execute_utility(StubCredentials::at(stub).valid_until(user, 1)), 0);

    env.call_private(user, StubCredentials::at(stub).issue(1, 200));
    env.call_private(user, StubCredentials::at(stub).issue(1, 300));
    env.call_private(user, StubCredentials::at(stub).issue(2, 400));
    assert_eq(env.execute_utility(StubCredentials::at(stub).valid_until(user, 1)), 300);
}
