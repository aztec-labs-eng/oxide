// `authorize` and `authorize_portals` as calls. TXE does not show the L2 to L1 messages of a call, so these tests show
// only that a call passes or fails. `messages.nr` asserts the messages.
//
// TXE has no call trace either, so the static call to the credentials contract is shown by behavior. The stub's
// `assert_valid_until` is `#[view]`, so a call to it that is not static fails, and a call that passes proves the
// static call. The stub checks only the `user`, policy and deadline that it gets, so a wrong value of each one fails
// the call.
//
// In `setup`, tier 0 is for `POLICY_A` and tier 1 for `POLICY_B`. No account holds a credential until a test issues
// one.
use crate::{
    DepositAuth::{self, MAX_AUTHORIZE_PORTALS},
    test::utils::{depositor, EXPIRY, issue, POLICY_B, portal_a, portal_b, SALT, set_limit, setup},
};
use aztec::{protocol::address::EthAddress, test::helpers::test_environment::CallPrivateOptions};

// The account does not sign and is not the sender. The PXE needs its scope to read its credential note.
#[test]
unconstrained fn authorize_passes_for_a_call_from_another_account_without_an_authwit() {
    let s = setup();
    issue(s, s.user, POLICY_B, EXPIRY);
    set_limit(s, 0, portal_a(), 1000);
    set_limit(s, 1, portal_a(), 2000);

    s.env.call_private_opts(
        s.other,
        CallPrivateOptions::new().with_additional_scopes([s.user]),
        DepositAuth::at(s.deposit_auth).authorize(s.user, portal_a(), depositor(), SALT, 0, 1, EXPIRY),
    );
}

// The sender holds a credential, so a contract that checked the sender in place of `user` would pass.
#[test(should_fail_with = "no credential through the deadline")]
unconstrained fn authorize_fails_when_only_the_sender_holds_the_credential() {
    let s = setup();
    issue(s, s.other, POLICY_B, EXPIRY);
    set_limit(s, 1, portal_a(), 2000);

    s.env.call_private_opts(
        s.other,
        CallPrivateOptions::new().with_additional_scopes([s.user]),
        DepositAuth::at(s.deposit_auth).authorize(s.user, portal_a(), depositor(), SALT, 1, 1, EXPIRY),
    );
}

// `user` holds a credential for the policy of tier 1, not for the policy of tier 0.
#[test(should_fail_with = "no credential through the deadline")]
unconstrained fn authorize_fails_for_a_held_tier_whose_policy_the_user_holds_no_credential_for() {
    let s = setup();
    issue(s, s.user, POLICY_B, EXPIRY);
    set_limit(s, 0, portal_a(), 1000);

    s.env.call_private(
        s.user,
        DepositAuth::at(s.deposit_auth).authorize(s.user, portal_a(), depositor(), SALT, 0, 0, EXPIRY),
    );
}

// A deadline equal to the expiry passes, see `authorize_passes_for_a_call_from_another_account_without_an_authwit`.
#[test(should_fail_with = "no credential through the deadline")]
unconstrained fn authorize_fails_for_a_deadline_after_the_expiry() {
    let s = setup();
    issue(s, s.user, POLICY_B, EXPIRY);
    set_limit(s, 1, portal_a(), 2000);

    s.env.call_private(
        s.user,
        DepositAuth::at(s.deposit_auth).authorize(s.user, portal_a(), depositor(), SALT, 1, 1, EXPIRY + 1),
    );
}

#[test(should_fail_with = "Trying to read from uninitialized PublicImmutable")]
unconstrained fn authorize_fails_without_a_limit_for_the_tier_at_the_portal() {
    let s = setup();
    issue(s, s.user, POLICY_B, EXPIRY);
    set_limit(s, 0, portal_b(), 1000);
    set_limit(s, 1, portal_a(), 2000);

    s.env.call_private(
        s.user,
        DepositAuth::at(s.deposit_auth).authorize(s.user, portal_a(), depositor(), SALT, 0, 1, EXPIRY),
    );
}

#[test(should_fail_with = "Trying to read from uninitialized PublicImmutable")]
unconstrained fn authorize_fails_without_a_limit_for_the_held_tier_at_the_portal() {
    let s = setup();
    issue(s, s.user, POLICY_B, EXPIRY);
    set_limit(s, 0, portal_a(), 1000);
    set_limit(s, 1, portal_b(), 2000);

    s.env.call_private(
        s.user,
        DepositAuth::at(s.deposit_auth).authorize(s.user, portal_a(), depositor(), SALT, 0, 1, EXPIRY),
    );
}

#[test(should_fail_with = "tier limit above the held tier limit")]
unconstrained fn authorize_fails_when_the_tier_limit_is_above_the_held_tier_limit() {
    let s = setup();
    issue(s, s.user, POLICY_B, EXPIRY);
    set_limit(s, 0, portal_a(), 2001);
    set_limit(s, 1, portal_a(), 2000);

    s.env.call_private(
        s.user,
        DepositAuth::at(s.deposit_auth).authorize(s.user, portal_a(), depositor(), SALT, 0, 1, EXPIRY),
    );
}

#[test(should_fail_with = "no credential through the deadline")]
unconstrained fn authorize_portals_fails_without_a_credential() {
    let s = setup();
    set_limit(s, 1, portal_a(), 2000);

    let portals: BoundedVec<EthAddress, MAX_AUTHORIZE_PORTALS> = BoundedVec::from_array([portal_a()]);
    s.env.call_private(
        s.user,
        DepositAuth::at(s.deposit_auth).authorize_portals(s.user, portals, depositor(), SALT, 1, 1, EXPIRY),
    );
}

// The first portal has both limits, so the call fails at the zero address.
#[test(should_fail_with = "Trying to read from uninitialized PublicImmutable")]
unconstrained fn authorize_portals_fails_for_a_portal_with_no_limit() {
    let s = setup();
    issue(s, s.user, POLICY_B, EXPIRY);
    set_limit(s, 0, portal_a(), 1000);
    set_limit(s, 1, portal_a(), 2000);

    let portals: BoundedVec<EthAddress, MAX_AUTHORIZE_PORTALS> =
        BoundedVec::from_array([portal_a(), EthAddress::zero()]);
    s.env.call_private(
        s.user,
        DepositAuth::at(s.deposit_auth).authorize_portals(s.user, portals, depositor(), SALT, 0, 1, EXPIRY),
    );
}
