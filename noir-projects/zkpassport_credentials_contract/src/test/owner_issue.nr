use crate::test::{DAY, DURATION, Setup, setup, setup_with_policy, T0, Terms};
use aztec::protocol::address::AztecAddress;

unconstrained fn setup_with_issuable_policy() -> (Setup, u128) {
    let s = setup();
    let mut terms = Terms::new();
    terms.owner_issuable = true;
    (s, s.create_policy(1, terms))
}

/// `setup_with_issuable_policy`, with `admin` as an issuer.
unconstrained fn setup_with_issuer() -> (Setup, u128, u64) {
    let (s, policy_id) = setup_with_issuable_policy();
    s.env.call_public(s.owner, s.target().add_issuer(s.admin, policy_id));
    let (_, since) = s.env.view_public(s.target().pending_is_issuer(s.admin, policy_id));
    (s, policy_id, since)
}

#[test]
unconstrained fn owner_issue_gives_a_credential_that_lasts_the_duration_from_the_anchor_block() {
    let (s, policy_id) = setup_with_issuable_policy();
    s.env.mine_block_at(T0 + 10);

    s.env.call_private(s.owner, s.target().owner_issue(s.user, policy_id));

    assert_eq(s.held_until(s.user, policy_id), T0 + 10 + DURATION);
    s.env.view_private(s.user, s.target().assert_held(s.user, policy_id));
}

#[test]
unconstrained fn owner_issue_batch_gives_a_credential_to_each_account_of_the_list() {
    let (s, policy_id) = setup_with_issuable_policy();

    s.env.call_private(s.owner, s.target().owner_issue_batch(BoundedVec::from_array([s.user, s.admin]), policy_id));

    for account in [s.user, s.admin] {
        assert(s.held_until(account, policy_id) != 0);
    }
    assert_eq(s.held_until(s.owner, policy_id), 0);
}

#[test]
unconstrained fn an_issuer_can_issue_one_day_after_add_issuer() {
    let (s, policy_id, since) = setup_with_issuer();
    assert(!s.env.view_public(s.target().is_issuer(s.admin, policy_id)));
    s.env.mine_block_at(since);

    s.env.call_private(s.admin, s.target().owner_issue(s.user, policy_id));

    assert(s.env.view_public(s.target().is_issuer(s.admin, policy_id)));
}

#[test(should_fail_with = "caller is not the policy owner or an issuer")]
unconstrained fn owner_issue_fails_for_an_issuer_one_day_after_remove_issuer() {
    let (s, policy_id, since) = setup_with_issuer();
    s.env.mine_block_at(since);
    s.env.call_public(s.owner, s.target().remove_issuer(s.admin, policy_id));
    s.env.mine_block_at(since + 2 * DAY);

    s.env.call_private(s.admin, s.target().owner_issue(s.user, policy_id));
}

#[test(should_fail_with = "caller is not the policy owner or an issuer")]
unconstrained fn owner_issue_fails_for_an_issuer_of_another_policy() {
    let (s, _, since) = setup_with_issuer();
    let mut terms = Terms::new();
    terms.owner_issuable = true;
    let other = s.create_policy(2, terms);
    s.env.mine_block_at(since);

    s.env.call_private(s.admin, s.target().owner_issue(s.user, other));
}

#[test(should_fail_with = "policy not issuable by the owner")]
unconstrained fn owner_issue_fails_for_a_policy_that_is_not_issuable() {
    let (s, policy_id) = setup_with_policy();
    s.env.call_private(s.owner, s.target().owner_issue(s.user, policy_id));
}

#[test(should_fail_with = "policy retired")]
unconstrained fn owner_issue_fails_for_a_retired_policy() {
    let (s, policy_id) = setup_with_issuable_policy();
    s.env.call_public(s.owner, s.target().retire(policy_id));
    s.env.mine_block_at(T0 + 2 * DAY);

    s.env.call_private(s.owner, s.target().owner_issue(s.user, policy_id));
}

#[test(should_fail_with = "zero address")]
unconstrained fn owner_issue_fails_for_the_zero_address() {
    let (s, policy_id) = setup_with_issuable_policy();
    s.env.call_private(s.owner, s.target().owner_issue(AztecAddress::zero(), policy_id));
}

#[test(should_fail_with = "policy not issuable by the owner")]
unconstrained fn add_issuer_fails_for_a_policy_that_is_not_issuable() {
    let (s, policy_id) = setup_with_policy();
    s.env.call_public(s.owner, s.target().add_issuer(s.admin, policy_id));
}

#[test(should_fail_with = "zero address")]
unconstrained fn add_issuer_fails_for_the_zero_address() {
    let (s, policy_id) = setup_with_issuable_policy();
    s.env.call_public(s.owner, s.target().add_issuer(AztecAddress::zero(), policy_id));
}

#[test(should_fail_with = "already an issuer")]
unconstrained fn a_second_add_issuer_fails_before_the_first_has_an_effect() {
    let (s, policy_id, _) = setup_with_issuer();
    s.env.call_public(s.owner, s.target().add_issuer(s.admin, policy_id));
}

#[test(should_fail_with = "not an issuer")]
unconstrained fn remove_issuer_fails_for_an_account_that_is_not_an_issuer() {
    let (s, policy_id) = setup_with_issuable_policy();
    s.env.call_public(s.owner, s.target().remove_issuer(s.admin, policy_id));
}

// An issuer cannot name or remove issuers.
#[test(should_fail_with = "caller is not the policy owner")]
unconstrained fn add_issuer_fails_for_an_issuer() {
    let (s, policy_id, since) = setup_with_issuer();
    s.env.mine_block_at(since);
    s.env.call_public(s.admin, s.target().add_issuer(s.user, policy_id));
}

#[test(should_fail_with = "caller is not the policy owner")]
unconstrained fn remove_issuer_fails_for_an_issuer() {
    let (s, policy_id, since) = setup_with_issuer();
    s.env.mine_block_at(since);
    s.env.call_public(s.admin, s.target().remove_issuer(s.admin, policy_id));
}
