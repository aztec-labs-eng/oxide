use aztec::{
    context::PrivateContext,
    nullifier::utils::compute_nullifier_existence_request,
    oracle::nullifiers::check_nullifier_exists,
    protocol::{address::AztecAddress, hash::{poseidon2_hash_with_separator, sha256_to_field}, traits::ToField},
};

global DOM_SEP__IDENTITY: Field = sha256_to_field("ZKPASSPORT_CREDENTIALS::IDENTITY".as_bytes());
global DOM_SEP__CLAIM: Field = sha256_to_field("ZKPASSPORT_CREDENTIALS::CLAIM".as_bytes());

/// Applies the rule of one account per passport and set of `components`. `identity` is the identifier of the passport.
///
/// The first call for `identity` claims it for `user`. It pushes two nullifiers: the identity nullifier, which is one
/// per passport and set of `components`, and the claim nullifier, which is one per passport, set of `components` and
/// account. A later call for the same account and `components` proves that the claim nullifier exists, and pushes
/// nothing. A call for another account pushes the identity nullifier again, so its transaction fails.
///
/// `nhk_app` is the app-siloed nullifier hiding key of `user`. It is in the claim nullifier, as in the `SingleUseClaim`
/// of aztec-nr, so the identifier of a passport is not sufficient to find the account that claimed it.
pub(crate) fn claim_identity(
    context: &mut PrivateContext,
    components: [Field; 3],
    identity: Field,
    user: AztecAddress,
    nhk_app: Field,
) {
    let claim = poseidon2_hash_with_separator(
        [nhk_app, components[0], components[1], components[2], identity, user.to_field()],
        DOM_SEP__CLAIM,
    );

    // Safety: the value is a hint. A false "claimed" fails the existence proof below. A false "not claimed" pushes
    // a claim nullifier that exists, so the transaction fails.
    let claimed = unsafe { check_nullifier_exists(claim) };
    if claimed {
        context.assert_nullifier_exists(compute_nullifier_existence_request(claim, context.this_address()));
    } else {
        context.push_nullifier_unsafe(poseidon2_hash_with_separator(
            [components[0], components[1], components[2], identity],
            DOM_SEP__IDENTITY,
        ));
        context.push_nullifier_unsafe(claim);
    }
}
