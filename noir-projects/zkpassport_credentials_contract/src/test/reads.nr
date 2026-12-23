use crate::{
    credential_note::CredentialNote,
    read::{credential_options, read_credential, read_held_at_inclusion},
    test::{DAY, IDENTITY, Proof, Setup, setup, setup_with_policy, T0, Terms},
    ZkPassportCredentials,
};
use aztec::{
    context::{calls::PrivateStaticCall, PrivateContext},
    note::note_getter_options::NoteStatus,
    protocol::{abis::function_selector::FunctionSelector, address::AztecAddress, traits::ToField},
    state_vars::{Owned, PrivateSet, StateVariable},
};

/// Calls `assert_held_until` as an app does: statically, by address and selector.
unconstrained fn assert_held_until(s: Setup, policy_id: u128, deadline: u64) {
    s.env.view_private(
        s.user,
        PrivateStaticCall::<_, _, ()>::new(
            s.credentials,
            comptime { FunctionSelector::from_signature("assert_held_until((Field),u128,u64)") },
            "assert_held_until",
            [s.user.to_field(), policy_id as Field, deadline as Field],
        ),
    );
}

/// `user` holds two credentials for the first policy, which end 10 and 11 days after `T0`, and one for the second,
/// which ends later. The credential that ends first is the first one, and the credential of the second policy is the
/// last one, so a read without the select on the time, the sort or the select on the policy finds the wrong one.
unconstrained fn setup_with_credentials() -> (Setup, u128, u128) {
    let s = setup();
    let mut terms = Terms::new();
    terms.duration = 10 * DAY;
    let policy_id = s.create_policy(1, terms);
    let other = s.create_policy(2, Terms::new());
    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0));
    s.env.mine_block_at(T0 + DAY);
    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0 + DAY));
    s.issue(s.user, other, Proof::new(IDENTITY, T0 + DAY));
    (s, policy_id, other)
}

#[test]
unconstrained fn the_reads_find_the_credential_of_the_policy_that_ends_last() {
    let (s, policy_id, _) = setup_with_credentials();

    assert_held_until(s, policy_id, T0 + 11 * DAY);
    assert_eq(s.held_until(s.user, policy_id), T0 + 11 * DAY);
}

#[test(should_fail_with = "no credential through the deadline")]
unconstrained fn assert_held_until_fails_for_a_deadline_after_the_last_credential_of_the_policy() {
    let (s, policy_id, _) = setup_with_credentials();

    assert_held_until(s, policy_id, T0 + 11 * DAY + 1);
}

#[test(should_fail_with = "no credential through the deadline")]
unconstrained fn assert_held_fails_after_the_last_credential_of_the_policy() {
    let (s, policy_id, _) = setup_with_credentials();
    s.env.mine_block_at(T0 + 11 * DAY + 1);

    s.env.view_private(s.user, s.target().assert_held(s.user, policy_id));
}

#[test]
unconstrained fn renounce_removes_each_credential_of_the_policy_and_no_other() {
    let (s, policy_id, other) = setup_with_credentials();

    s.env.call_private(s.user, s.target().renounce(policy_id));

    assert_eq(s.held_until(s.user, policy_id), 0);
    assert(s.held_until(s.user, other) != 0);
}

#[test(should_fail_with = "nothing to renounce")]
unconstrained fn renounce_fails_without_a_credential_of_the_caller() {
    let (s, policy_id, _) = setup_with_credentials();

    s.env.call_private(s.owner, s.target().renounce(policy_id));
}

/// The credentials of `account`, as the contract reads them.
fn credentials_of(
    context: &mut PrivateContext,
    account: AztecAddress,
) -> PrivateSet<CredentialNote, &mut PrivateContext> {
    Owned::<PrivateSet<CredentialNote, &mut PrivateContext>, &mut PrivateContext>::new(
        context,
        ZkPassportCredentials::storage_layout().credentials.slot,
    )
        .at(account)
}

// The PXE does not give a nullified note to the contract, so the test asks for it, as a changed PXE would give it.
#[test(should_fail_with = "Cannot prove nullifier non-inclusion")]
unconstrained fn a_read_fails_for_a_renounced_credential_that_the_pxe_gives() {
    let (s, policy_id) = setup_with_policy();
    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0));
    s.env.call_private(s.user, s.target().renounce(policy_id));

    s.env.private_context_at(s.credentials, |context| {
        let options = credential_options(policy_id, 0, T0).set_status(NoteStatus.ACTIVE_OR_NULLIFIED);
        let _ = read_credential(context, credentials_of(context, s.user), options);
    });
}

#[test]
unconstrained fn a_transaction_that_reads_a_held_credential_expires_with_it() {
    let (s, policy_id) = setup_with_policy();
    s.issue(s.user, policy_id, Proof::new(IDENTITY, T0));
    let held_until = s.held_until(s.user, policy_id);
    s.env.mine_block_at(held_until - 10);

    s.env.private_context_at(s.credentials, |context| {
        read_held_at_inclusion(context, credentials_of(context, s.user), policy_id, 0);
        assert_eq(context.finish().expiration_timestamp, held_until);
    });
}
