use crate::{test::{DAY, DOMAIN, IDENTITY, Proof, setup, setup_with_policy, T0, Terms}, ZkPassportCredentials};
use aztec::protocol::{address::AztecAddress, traits::FromField};
use zkpassport_policy_evaluator_interface::PROOF_KIND_GOVERNMENT_SIGNED;

unconstrained fn construct(domain: Field, admin: AztecAddress, evaluator: AztecAddress) {
    let mut env = setup().env;
    let deployer = env.create_light_account();
    let _ = env.deploy("ZkPassportCredentials").with_public_initializer(
        deployer,
        ZkPassportCredentials::interface().constructor(domain, admin, evaluator),
    );
}

#[test(should_fail_with = "zero domain")]
unconstrained fn the_constructor_fails_for_a_zero_domain() {
    construct(0, AztecAddress::from_field(1), AztecAddress::from_field(2));
}

#[test(should_fail_with = "zero address")]
unconstrained fn the_constructor_fails_for_a_zero_admin() {
    construct(DOMAIN, AztecAddress::zero(), AztecAddress::from_field(2));
}

#[test(should_fail_with = "zero address")]
unconstrained fn the_constructor_fails_for_a_zero_evaluator() {
    construct(DOMAIN, AztecAddress::from_field(1), AztecAddress::zero());
}

// Private functions read the old value for one day after each change.
#[test]
unconstrained fn issue_passes_again_one_day_after_unpause() {
    let (s, policy_id) = setup_with_policy();
    s.env.call_public(s.admin, s.target().pause());
    assert(!s.env.view_public(s.target().paused()));
    let (pending, since) = s.env.view_public(s.target().pending_paused());
    assert(pending);
    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0));

    s.env.mine_block_at(since);
    assert(s.env.view_public(s.target().paused()));
    s.env.call_public(s.admin, s.target().unpause());
    s.env.mine_block_at(since + 2 * DAY);

    s.issue(s.user, policy_id, Proof::new(IDENTITY, since + 2 * DAY));
}

#[test(should_fail_with = "paused")]
unconstrained fn issue_fails_one_day_after_pause() {
    let (s, policy_id) = setup_with_policy();
    s.env.call_public(s.admin, s.target().pause());
    s.env.mine_block_at(T0 + 2 * DAY);

    s.env.call_private(s.user, s.target().issue(s.user, policy_id, PROOF_KIND_GOVERNMENT_SIGNED));
}

// A public function reads the pending value, so the pause has an effect at once.
#[test(should_fail_with = "paused")]
unconstrained fn create_policy_fails_right_after_pause() {
    let s = setup();
    s.env.call_public(s.admin, s.target().pause());

    let _ = s.create_policy(1, Terms::new());
}

#[test(should_fail_with = "paused status does not change")]
unconstrained fn a_second_pause_fails_before_the_first_has_an_effect() {
    let s = setup();
    s.env.call_public(s.admin, s.target().pause());
    s.env.call_public(s.admin, s.target().pause());
}

// The second change replaces the first, which never has an effect.
#[test]
unconstrained fn the_last_domain_set_in_one_day_is_the_next_domain() {
    let (s, policy_id) = setup_with_policy();
    s.env.call_public(s.admin, s.target().set_domain(DOMAIN + 1));
    s.env.call_public(s.admin, s.target().set_domain(DOMAIN + 2));
    assert_eq(s.env.view_public(s.target().domain()), DOMAIN);
    let (pending, since) = s.env.view_public(s.target().pending_domain());
    assert_eq(pending, DOMAIN + 2);
    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0));

    s.env.mine_block_at(since);

    assert_eq(s.env.view_public(s.target().domain()), DOMAIN + 2);
    let mut proof = Proof::new(IDENTITY, since);
    proof.domain = DOMAIN + 2;
    s.issue(s.user, policy_id, proof);
}

#[test(should_fail_with = "zero domain")]
unconstrained fn set_domain_fails_for_zero() {
    let s = setup();
    s.env.call_public(s.admin, s.target().set_domain(0));
}

#[test(should_fail_with = "zero address")]
unconstrained fn set_policy_evaluator_fails_for_zero() {
    let s = setup();
    s.env.call_public(s.admin, s.target().set_policy_evaluator(AztecAddress::zero()));
}

#[test(should_fail_with = "zero address")]
unconstrained fn transfer_admin_fails_for_zero() {
    let s = setup();
    s.env.call_public(s.admin, s.target().transfer_admin(AztecAddress::zero()));
}

#[test]
unconstrained fn transfer_admin_gives_the_role_to_the_new_admin() {
    let s = setup();
    s.env.call_public(s.admin, s.target().transfer_admin(s.user));

    assert_eq(s.env.view_public(s.target().admin()), s.user);
    s.env.call_public(s.user, s.target().pause());
}

#[test(should_fail_with = "caller is not the admin")]
unconstrained fn pause_fails_for_a_caller_that_is_not_the_admin() {
    let s = setup();
    s.env.call_public(s.owner, s.target().pause());
}

#[test(should_fail_with = "caller is not the admin")]
unconstrained fn transfer_admin_fails_for_a_caller_that_is_not_the_admin() {
    let s = setup();
    s.env.call_public(s.owner, s.target().transfer_admin(s.owner));
}

#[test(should_fail_with = "caller is not the admin")]
unconstrained fn set_policy_evaluator_fails_for_a_caller_that_is_not_the_admin() {
    let s = setup();
    s.env.call_public(s.owner, s.target().set_policy_evaluator(s.evaluator));
}

#[test(should_fail_with = "caller is not the admin")]
unconstrained fn set_domain_fails_for_a_caller_that_is_not_the_admin() {
    let s = setup();
    s.env.call_public(s.owner, s.target().set_domain(DOMAIN + 1));
}
