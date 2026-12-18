use crate::{DepositAuth, test::utils::{POLICY_A, POLICY_B, portal_a, portal_b, set_limit, setup}};
use aztec::protocol::address::{AztecAddress, EthAddress};

#[test(should_fail_with = "caller is not the owner")]
unconstrained fn add_tier_fails_for_another_account() {
    let s = setup();
    s.env.call_public(
        s.other,
        DepositAuth::at(s.deposit_auth).add_tier(
            2,
            DepositAuth::Tier { credentials: s.credentials, policy_id: POLICY_A },
        ),
    );
}

// A second send of the call that added tier 1.
#[test(should_fail_with = "tier id is not the next id")]
unconstrained fn add_tier_fails_for_an_id_that_is_not_the_next() {
    let s = setup();
    s.env.call_public(
        s.owner,
        DepositAuth::at(s.deposit_auth).add_tier(
            1,
            DepositAuth::Tier { credentials: s.credentials, policy_id: POLICY_B },
        ),
    );
}

// `setup` adds the tier of `POLICY_A`, then the tier of `POLICY_B`.
#[test]
unconstrained fn add_tier_gives_the_next_id() {
    let s = setup();
    let deposit_auth = DepositAuth::at(s.deposit_auth);
    assert_eq(s.env.execute_utility(deposit_auth.get_tier_count()), 2);
    assert(
        s.env.execute_utility(deposit_auth.get_tier(0))
            == DepositAuth::Tier { credentials: s.credentials, policy_id: POLICY_A },
    );
    assert(
        s.env.execute_utility(deposit_auth.get_tier(1))
            == DepositAuth::Tier { credentials: s.credentials, policy_id: POLICY_B },
    );
}

#[test(should_fail_with = "zero credentials address")]
unconstrained fn add_tier_fails_for_the_zero_credentials_address() {
    let s = setup();
    s.env.call_public(
        s.owner,
        DepositAuth::at(s.deposit_auth).add_tier(
            2,
            DepositAuth::Tier { credentials: AztecAddress::zero(), policy_id: POLICY_A },
        ),
    );
}

#[test(should_fail_with = "caller is not the owner")]
unconstrained fn set_limit_fails_for_another_account() {
    let s = setup();
    s.env.call_public(s.other, DepositAuth::at(s.deposit_auth).set_limit(0, portal_a(), 1000));
}

// `setup` adds tiers 0 and 1.
#[test(should_fail_with = "unknown tier")]
unconstrained fn set_limit_fails_for_an_unknown_tier() {
    let s = setup();
    set_limit(s, 2, portal_a(), 1000);
}

#[test(should_fail_with = "zero portal")]
unconstrained fn set_limit_fails_for_the_zero_portal() {
    let s = setup();
    set_limit(s, 0, EthAddress::zero(), 1000);
}

#[test(should_fail_with = "zero cap")]
unconstrained fn set_limit_fails_for_a_zero_cap() {
    let s = setup();
    set_limit(s, 0, portal_a(), 0);
}

// The limit is a `PublicImmutable`, so a second write emits its initialization nullifier again.
#[test(should_fail_with = "Attempted to emit duplicate nullifier")]
unconstrained fn set_limit_fails_when_the_limit_is_set() {
    let s = setup();
    set_limit(s, 0, portal_a(), 1000);
    set_limit(s, 0, portal_a(), 2000);
}

#[test]
unconstrained fn get_limit_returns_the_limit_or_zero() {
    let s = setup();
    set_limit(s, 0, portal_a(), 1000);
    let deposit_auth = DepositAuth::at(s.deposit_auth);
    assert_eq(s.env.execute_utility(deposit_auth.get_limit(0, portal_a())), 1000);
    assert_eq(s.env.execute_utility(deposit_auth.get_limit(0, portal_b())), 0);
    assert_eq(s.env.execute_utility(deposit_auth.get_limit(1, portal_a())), 0);
}
