use aztec::{
    context::PrivateContext,
    keys::getters::get_public_keys,
    nullifier::utils::compute_nullifier_existence_request,
    oracle::nullifiers::check_nullifier_exists,
    protocol::{address::AztecAddress, hash::{poseidon2_hash_with_separator, sha256_to_field}, traits::ToField},
};
use zkpassport_aztec_verifier::verify::{emit_custom_uniqueness_nullifier, UniqueIdentifier};

/// The domain separator of the claim nullifier.
pub global DOM_SEP__CREDENTIALS_CLAIM: Field = sha256_to_field("ZKPASSPORT_CREDENTIALS::CLAIM".as_bytes());

/// Applies the rule of one account per passport and set of `components`.
///
/// The first call for `identity` claims it for `user`. It pushes two nullifiers: the identity nullifier of the
/// zkPassport library, which is one per passport and set of `components`, and the claim nullifier, which is one per
/// passport, set of `components` and account. A later call for the same account and `components` proves that the
/// claim nullifier exists, and pushes nothing. A call for another account pushes the identity nullifier again, so its
/// transaction fails.
///
/// The claim nullifier holds the app-siloed nullifier hiding key of `user`, as the `SingleUseClaim` of aztec-nr does.
/// Thus only a PXE that has the keys of `user` can make the call, and the identifier of a passport is not sufficient
/// to find the account that claimed it.
pub fn claim_identity(
    context: &mut PrivateContext,
    components: [Field; 3],
    identity: UniqueIdentifier,
    user: AztecAddress,
) {
    let nhk_app = context.request_nhk_app(get_public_keys(user).npk_m_hash);
    let claim = poseidon2_hash_with_separator(
        [nhk_app, components[0], components[1], components[2], identity.value, user.to_field()],
        DOM_SEP__CREDENTIALS_CLAIM,
    );

    // Safety: the value is a hint. A false "claimed" fails the existence proof below. A false "not claimed" pushes
    // a claim nullifier that exists, so the transaction fails.
    let claimed = unsafe { check_nullifier_exists(claim) };
    if claimed {
        context.assert_nullifier_exists(compute_nullifier_existence_request(claim, context.this_address()));
    } else {
        // The library rejects a zero identifier.
        emit_custom_uniqueness_nullifier(context, identity, components);
        context.push_nullifier_unsafe(claim);
    }
}
