use crate::test::{DAY, IDENTITY, Proof, Setup, setup, setup_with_policy, T0, Terms};
use aztec::protocol::address::AztecAddress;

/// A policy that gives its owner each power.
unconstrained fn setup_with_bannable_policy() -> (Setup, u128) {
    let s = setup();
    (s, create_bannable_policy(s, 1))
}

unconstrained fn create_bannable_policy(s: Setup, salt: u128) -> u128 {
    let mut terms = Terms::new();
    terms.owner_issuable = true;
    terms.owner_bannable = true;
    terms.owner_editable = true;
    s.create_policy(salt, terms)
}

/// Moves to the time from which the last change of the ban has an effect.
unconstrained fn wait(s: Setup, account: AztecAddress, policy_id: u128) {
    let (_, since) = s.env.view_public(s.target().pending_banned(account, policy_id));
    s.env.mine_block_at(since);
}

unconstrained fn ban(s: Setup, account: AztecAddress, policy_id: u128) {
    s.env.call_public(s.owner, s.target().ban(account, policy_id));
    wait(s, account, policy_id);
}

unconstrained fn unban(s: Setup, account: AztecAddress, policy_id: u128) {
    s.env.call_public(s.owner, s.target().unban(account, policy_id));
    wait(s, account, policy_id);
}

#[test]
unconstrained fn a_ban_ends_only_the_credentials_of_the_account_for_the_policy() {
    let (s, policy_id) = setup_with_bannable_policy();
    let other = create_bannable_policy(s, 2);
    s.env.call_private(s.owner, s.target().owner_issue_batch(BoundedVec::from_array([s.user, s.admin]), policy_id));
    s.env.call_private(s.owner, s.target().owner_issue(s.user, other));

    ban(s, s.user, policy_id);

    assert(s.env.view_public(s.target().banned(s.user, policy_id)));
    assert_eq(s.held_until(s.user, policy_id), 0);
    s.env.view_private(s.admin, s.target().assert_held(s.admin, policy_id));
    s.env.view_private(s.user, s.target().assert_held(s.user, other));
}

#[test(should_fail_with = "account banned")]
unconstrained fn assert_held_fails_for_a_banned_account() {
    let (s, policy_id) = setup_with_bannable_policy();
    s.env.call_private(s.owner, s.target().owner_issue(s.user, policy_id));
    ban(s, s.user, policy_id);

    s.env.view_private(s.user, s.target().assert_held(s.user, policy_id));
}

#[test(should_fail_with = "account banned")]
unconstrained fn assert_held_until_fails_for_a_banned_account() {
    let (s, policy_id) = setup_with_bannable_policy();
    s.env.call_private(s.owner, s.target().owner_issue(s.user, policy_id));
    ban(s, s.user, policy_id);

    s.env.view_private(s.user, s.target().assert_held_until(s.user, policy_id, T0 + 2 * DAY));
}

#[test(should_fail_with = "account banned")]
unconstrained fn issue_fails_for_a_banned_account() {
    let (s, policy_id) = setup_with_bannable_policy();
    ban(s, s.user, policy_id);

    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0 + DAY));
}

#[test(should_fail_with = "account banned")]
unconstrained fn owner_issue_fails_for_a_banned_account() {
    let (s, policy_id) = setup_with_bannable_policy();
    ban(s, s.user, policy_id);

    s.env.call_private(s.owner, s.target().owner_issue(s.user, policy_id));
}

// The credential comes after the ban, but before the ban has an effect.
#[test(should_fail_with = "no credential through the deadline")]
unconstrained fn unban_does_not_restore_a_credential_issued_while_the_ban_was_pending() {
    let (s, policy_id) = setup_with_bannable_policy();
    s.env.call_public(s.owner, s.target().ban(s.user, policy_id));
    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0));
    wait(s, s.user, policy_id);
    unban(s, s.user, policy_id);

    assert_eq(s.held_until(s.user, policy_id), 0);
    s.env.view_private(s.user, s.target().assert_held(s.user, policy_id));
}

// The credential that the ban ended lasts longer than the new one, so a read that sorts first finds the wrong one.
#[test]
unconstrained fn an_account_can_get_a_new_credential_after_unban() {
    let (s, policy_id) = setup_with_bannable_policy();
    s.env.call_private(s.owner, s.target().owner_issue(s.user, policy_id));
    let old = s.held_until(s.user, policy_id);
    s.env.call_public(s.owner, s.target().set_credential_duration(policy_id, DAY));
    ban(s, s.user, policy_id);
    unban(s, s.user, policy_id);

    s.env.call_private(s.owner, s.target().owner_issue(s.user, policy_id));

    let new = s.held_until(s.user, policy_id);
    assert((new != 0) & (new < old));
    s.env.view_private(s.user, s.target().assert_held_until(s.user, policy_id, new));
}

#[test(should_fail_with = "a change of the ban is pending")]
unconstrained fn unban_fails_while_the_ban_is_pending() {
    let (s, policy_id) = setup_with_bannable_policy();
    s.env.call_public(s.owner, s.target().ban(s.user, policy_id));
    s.env.call_public(s.owner, s.target().unban(s.user, policy_id));
}

#[test(should_fail_with = "account banned")]
unconstrained fn a_second_ban_fails() {
    let (s, policy_id) = setup_with_bannable_policy();
    s.env.call_public(s.owner, s.target().ban(s.user, policy_id));
    s.env.call_public(s.owner, s.target().ban(s.user, policy_id));
}

#[test(should_fail_with = "account not banned")]
unconstrained fn unban_fails_for_an_account_that_is_not_banned() {
    let (s, policy_id) = setup_with_bannable_policy();
    s.env.call_public(s.owner, s.target().unban(s.user, policy_id));
}

// `user` is banned already, and `admin` is in the list two times.
#[test]
unconstrained fn the_batches_skip_an_account_that_has_the_requested_state() {
    let (s, policy_id) = setup_with_bannable_policy();
    s.env.call_public(s.owner, s.target().ban(s.user, policy_id));
    let accounts = BoundedVec::from_array([s.user, s.admin, s.admin]);

    s.env.call_public(s.owner, s.target().ban_batch(accounts, policy_id));
    wait(s, s.admin, policy_id);
    for account in [s.user, s.admin] {
        assert(s.env.view_public(s.target().banned(account, policy_id)));
    }

    s.env.call_public(s.owner, s.target().unban_batch(accounts, policy_id));
    wait(s, s.admin, policy_id);
    for account in [s.user, s.admin] {
        assert(!s.env.view_public(s.target().banned(account, policy_id)));
    }
}

#[test(should_fail_with = "policy not bannable")]
unconstrained fn ban_fails_for_a_policy_that_is_not_bannable() {
    let (s, policy_id) = setup_with_policy();
    s.env.call_public(s.owner, s.target().ban(s.user, policy_id));
}

#[test(should_fail_with = "policy not bannable")]
unconstrained fn ban_batch_fails_for_a_policy_that_is_not_bannable() {
    let (s, policy_id) = setup_with_policy();
    s.env.call_public(s.owner, s.target().ban_batch(BoundedVec::from_array([s.user]), policy_id));
}

#[test]
unconstrained fn an_issuer_can_ban() {
    let (s, policy_id) = setup_with_bannable_policy();
    s.env.call_public(s.owner, s.target().add_issuer(s.admin, policy_id));
    s.env.call_public(s.admin, s.target().ban(s.user, policy_id));
    assert(s.env.view_public(s.target().pending_banned(s.user, policy_id)).0);
}

// Each function, for a caller that is not the owner or an issuer.
#[test(should_fail_with = "caller is not the policy owner or an issuer")]
unconstrained fn ban_fails_for_another_caller() {
    let (s, policy_id) = setup_with_bannable_policy();
    s.env.call_public(s.admin, s.target().ban(s.user, policy_id));
}

#[test(should_fail_with = "caller is not the policy owner or an issuer")]
unconstrained fn ban_batch_fails_for_another_caller() {
    let (s, policy_id) = setup_with_bannable_policy();
    s.env.call_public(s.admin, s.target().ban_batch(BoundedVec::from_array([s.user]), policy_id));
}

#[test(should_fail_with = "caller is not the policy owner or an issuer")]
unconstrained fn unban_fails_for_the_banned_account() {
    let (s, policy_id) = setup_with_bannable_policy();
    ban(s, s.user, policy_id);
    s.env.call_public(s.user, s.target().unban(s.user, policy_id));
}

#[test(should_fail_with = "caller is not the policy owner or an issuer")]
unconstrained fn unban_batch_fails_for_the_banned_account() {
    let (s, policy_id) = setup_with_bannable_policy();
    ban(s, s.user, policy_id);
    s.env.call_public(s.user, s.target().unban_batch(BoundedVec::from_array([s.user]), policy_id));
}
