use crate::{
    test::{
        countries, create_policy, DAY, DOMAIN, IDENTITY, IRN, issue, issue_twice_in_one_transaction, NAMESPACE, PERIOD,
        PRK, Proof, pushed_nullifiers, setup, setup_service_with_policy, setup_with_policy, store_capsules,
        store_face_match_capsule, store_proof_capsule, store_sanctions_capsule, T0, valid_until,
    },
    ZkPassportCredentials,
};
use aztec::{
    protocol::address::AztecAddress,
    test::helpers::{test_environment::TestEnvironment, txe_oracles::get_last_tx_effects},
};
use zkpassport::{
    commitments::nationality_exclusion_commitment,
    constants::{NULLIFIER_TYPE_NON_SALTED, NULLIFIER_TYPE_SALTED_MOCK, VERIFICATION_METHOD_UIDAI_AADHAAR},
};
use zkpassport_aztec_verifier::verify::scope_hash;

/// Policy 0 excludes North Korea. Policy 1 excludes Iran and North Korea, and its credentials last 5 days.
unconstrained fn setup_with_two_lists() -> (TestEnvironment, AztecAddress, AztecAddress) {
    let (mut env, credentials, admin) = setup();
    create_policy(env, credentials, admin, 0, PERIOD, PERIOD, NAMESPACE);
    env.call_public(
        admin,
        ZkPassportCredentials::at(credentials).create_policy(1, 5 * DAY, true, PERIOD, NAMESPACE, countries([IRN, PRK])),
    );
    let user = env.create_light_account();
    (env, credentials, user)
}

/// A proof dated `T0` that `issue` accepts for `user` under policy 1 of `setup_with_two_lists`. It commits to the
/// countries as the ZKPassport SDK takes them, in any order.
fn proof_for_policy_1(user: AztecAddress) -> Proof {
    let mut proof = Proof::new(user, IDENTITY, T0);
    proof.nationality_exclusion = nationality_exclusion_commitment(["PRK", "IRN"]);
    proof
}

// The anchor block is one second before the end of the credential, the last time at which `issue` passes.
#[test]
unconstrained fn issue_stores_a_credential_for_the_policy_that_lasts_its_duration_from_the_proof_date() {
    let (env, credentials, user) = setup_with_two_lists();
    env.mine_block_at(T0 + 5 * DAY - 1);

    issue(env, credentials, user, 1, proof_for_policy_1(user));

    assert_eq(valid_until(env, credentials, user, 1), T0 + 5 * DAY);
    assert_eq(valid_until(env, credentials, user, 0), 0);
}

#[test(should_fail_with = "credential expired")]
unconstrained fn issue_fails_when_the_credential_ends_at_the_anchor_block_time() {
    let (env, credentials, user) = setup_with_two_lists();
    env.mine_block_at(T0 + 5 * DAY);

    issue(env, credentials, user, 1, proof_for_policy_1(user));
}

#[test(should_fail_with = "param commitment mismatch")]
unconstrained fn issue_fails_for_a_proof_that_excludes_the_countries_of_another_policy() {
    let (env, credentials, user) = setup_with_two_lists();

    issue(env, credentials, user, 0, proof_for_policy_1(user));
}

// The proof is dated in the binding period after the one of the anchor block. The second account passes in that
// later period only if the first claim is in the period of the anchor block.
#[test]
unconstrained fn issue_counts_a_proof_dated_ahead_of_the_anchor_block_from_the_anchor_block_time() {
    let (mut env, credentials, alice) = setup_with_policy();
    let bob = env.create_light_account();
    let anchor_time = T0 + PERIOD - 10;
    env.mine_block_at(anchor_time);

    issue(
        env,
        credentials,
        alice,
        0,
        Proof::new(alice, IDENTITY, T0 + PERIOD + 10),
    );

    assert_eq(valid_until(env, credentials, alice, 0), anchor_time + PERIOD);
    env.mine_block_at(T0 + PERIOD + 20);
    issue(
        env,
        credentials,
        bob,
        0,
        Proof::new(bob, IDENTITY, T0 + PERIOD + 20),
    );
    assert_eq(valid_until(env, credentials, bob, 0), T0 + 2 * PERIOD + 20);
}

// Each test below changes one thing of a proof and its capsules that `issue` accepts.
#[test(should_fail_with = "param commitment mismatch")]
unconstrained fn issue_fails_for_a_proof_bound_to_another_account() {
    let (mut env, credentials, user) = setup_with_policy();
    let other = env.create_light_account();

    issue(env, credentials, user, 0, Proof::new(other, IDENTITY, T0));
}

#[test(should_fail_with = "wrong service scope")]
unconstrained fn issue_fails_for_a_proof_with_another_scope() {
    let (env, credentials, user) = setup_with_policy();
    let mut proof = Proof::new(user, IDENTITY, T0);
    proof.scope = scope_hash("another-scope");

    issue(env, credentials, user, 0, proof);
}

#[test]
unconstrained fn issue_accepts_a_proof_for_the_domain_of_the_deploy() {
    let (env, credentials, user) = setup_service_with_policy(scope_hash("staging.zk.money"), false);
    let mut proof = Proof::new(user, IDENTITY, T0);
    proof.domain = scope_hash("staging.zk.money");

    issue(env, credentials, user, 0, proof);

    assert_eq(valid_until(env, credentials, user, 0), T0 + PERIOD);
}

#[test(should_fail_with = "nullifier type requires dev mode")]
unconstrained fn issue_fails_for_a_proof_of_a_mock_document_without_dev_mode() {
    let (env, credentials, user) = setup_with_policy();
    let mut proof = Proof::new(user, IDENTITY, T0);
    proof.nullifier_type = NULLIFIER_TYPE_SALTED_MOCK;

    issue(env, credentials, user, 0, proof);
}

#[test]
unconstrained fn issue_accepts_a_proof_of_a_mock_document_in_dev_mode() {
    let (env, credentials, user) = setup_service_with_policy(scope_hash(DOMAIN), true);
    let mut proof = Proof::new(user, IDENTITY, T0);
    proof.nullifier_type = NULLIFIER_TYPE_SALTED_MOCK;

    issue(env, credentials, user, 0, proof);

    assert_eq(valid_until(env, credentials, user, 0), T0 + PERIOD);
}

#[test(should_fail_with = "wrong unique identifier type")]
unconstrained fn issue_fails_for_a_proof_with_an_identifier_that_is_not_salted() {
    let (env, credentials, user) = setup_with_policy();
    let mut proof = Proof::new(user, IDENTITY, T0);
    proof.nullifier_type = NULLIFIER_TYPE_NON_SALTED;

    issue(env, credentials, user, 0, proof);
}

#[test(should_fail_with = "oprf pk hash mismatch")]
unconstrained fn issue_fails_for_a_proof_with_another_oprf_key_hash() {
    let (env, credentials, user) = setup_with_policy();
    let mut proof = Proof::new(user, IDENTITY, T0);
    proof.oprf_pk_hash += 1;

    issue(env, credentials, user, 0, proof);
}

#[test(should_fail_with = "verification method not allowed")]
unconstrained fn issue_fails_for_an_aadhaar_proof() {
    let (env, credentials, user) = setup_with_policy();
    let mut proof = Proof::new(user, IDENTITY, T0);
    proof.verification_method = VERIFICATION_METHOD_UIDAI_AADHAAR;

    issue(env, credentials, user, 0, proof);
}

#[test(should_fail_with = "missing sanctions capsule")]
unconstrained fn issue_fails_without_the_sanctions_capsule() {
    let (env, credentials, user) = setup_with_policy();
    store_proof_capsule(env, credentials, user, Proof::new(user, IDENTITY, T0));
    store_face_match_capsule(env, credentials, user);

    env.call_private(user, ZkPassportCredentials::at(credentials).issue(user, 0));
}

#[test(should_fail_with = "missing face match capsule")]
unconstrained fn issue_fails_without_the_face_match_capsule() {
    let (env, credentials, user) = setup_with_policy();
    store_proof_capsule(env, credentials, user, Proof::new(user, IDENTITY, T0));
    store_sanctions_capsule(env, credentials, user);

    env.call_private(user, ZkPassportCredentials::at(credentials).issue(user, 0));
}

// The caller of `issue` is a contract and the transaction is sent by another account. No authwit exists. The
// second call finds the claim of the first call, which is pending in the same transaction, so the transaction has
// two credentials and one claim.
#[test]
unconstrained fn issue_passes_twice_in_one_transaction_from_another_address_and_stores_the_credentials_for_the_user() {
    let (mut env, credentials, user) = setup_with_policy();
    let sender = env.create_light_account();
    store_capsules(env, credentials, user, Proof::new(user, IDENTITY, T0));

    issue_twice_in_one_transaction(&mut env, credentials, sender, [user, user]);

    assert_eq(get_last_tx_effects().note_hashes.len(), 2);
    assert_eq(pushed_nullifiers(), 2);
    assert_eq(valid_until(env, credentials, user, 0), T0 + PERIOD);
    assert_eq(valid_until(env, credentials, sender, 0), 0);
}
