use aztec::{
    context::PrivateContext,
    nullifier::utils::compute_nullifier_existence_request,
    oracle::nullifiers::check_nullifier_exists,
    protocol::{address::AztecAddress, hash::{poseidon2_hash_with_separator, sha256_to_field}, traits::ToField},
};

global DOM_SEP__IDENTITY: Field = sha256_to_field("ZKPASSPORT_CREDENTIALS::IDENTITY".as_bytes());
global DOM_SEP__CLAIM: Field = sha256_to_field("ZKPASSPORT_CREDENTIALS::CLAIM".as_bytes());

/// Applies the rule of one account per passport for `policy_id`. `identity` is the identifier of the passport.
///
/// The first call for `identity` claims it for `user`, for good. It pushes two nullifiers: the identity nullifier, which
/// is one per passport and policy, and the claim nullifier, which is one per passport, policy and account. A later call
/// for the same account and policy proves that the claim nullifier exists, and pushes nothing. A call for another
/// account pushes the identity nullifier again, so its transaction fails.
///
/// TODO(ZKP-677): let a passport move to a new account. A wallet that adds a passkey can get a new address, and that
/// address cannot get a credential for the policy.
///
/// `nhk_app` is the app-siloed nullifier hiding key of `user`. It is in the claim nullifier, as in the `SingleUseClaim`
/// of aztec-nr, so the identifier of a passport is not sufficient to find the account that claimed it.
pub(crate) fn claim_identity(
    context: &mut PrivateContext,
    policy_id: u128,
    identity: Field,
    user: AztecAddress,
    nhk_app: Field,
) {
    let claim = poseidon2_hash_with_separator(
        [nhk_app, policy_id as Field, identity, user.to_field()],
        DOM_SEP__CLAIM,
    );

    // Safety: the value is a hint. A false "claimed" fails the existence proof below. A false "not claimed" pushes
    // a claim nullifier that exists, so the transaction fails.
    let claimed = unsafe { check_nullifier_exists(claim) };
    if claimed {
        context.assert_nullifier_exists(compute_nullifier_existence_request(claim, context.this_address()));
    } else {
        context.push_nullifier_unsafe(poseidon2_hash_with_separator([policy_id as Field, identity], DOM_SEP__IDENTITY));
        context.push_nullifier_unsafe(claim);
    }
}
