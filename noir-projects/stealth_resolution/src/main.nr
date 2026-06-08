//! Stealth deposit resolution circuit.
//!
//! Run by a resolver during CCIP name resolution. Given the resolver's K1 private key, the
//! recipient's K1 public key, the recipient's L2 address, a `day` and a `nonce`, the resolver
//! computes a one-time `recipientHash` (the L1-visible deposit commitment) and a one-time
//! `recoveryAddress` (the EOA that may refund the StealthDeposit contract if no relayer sweeps),
//! and proves they were derived correctly.
//!
//! The registry's `resolveWithProof` callback verifies this proof on L1 and then checks
//! `day == block.timestamp / SECONDS_PER_DAY` against EVM state (the circuit itself has no view
//! of `block.timestamp`).

mod helpers;

use asserted_token_lib::content_hash::compute_stealth_recipient_hash;
use aztec::protocol::{address::{AztecAddress, EthAddress}, traits::ToField};
use bigcurve::{BigCurve, curves::secp256k1::{Secp256k1, Secp256k1Scalar}};
use bignum::Secp256k1_Fr;

use crate::helpers::{
    DOM_SEP__STEALTH_K, field_digest_to_scalar, fields_to_be_bytes, hash, point_to_be_bytes,
    scalar_to_field, secp256k1_point_to_eth_address,
};

/// Upper bound on nonces per (resolver, recipient, day).
pub global MAX_NONCE: u32 = 1_000_000;

/// Proves the resolver's commitment to a StealthDeposit contract.
/// 1. Prove the nonce is in range.
/// 2. Prove the resolver's public key is the discrete log of its private key.
/// 3. Asserts the recipient hash is equal to the expected value.
/// 4. Asserts the recovery address is equal to the expected value.
fn main(
    recipient_hash: pub [u8; 32],
    recovery_address: pub EthAddress,
    day: pub u32,
    user_public_key: pub Secp256k1,
    resolver_public_key: pub Secp256k1,
    user_l2_address: pub AztecAddress,
    resolver_private_key: Secp256k1Scalar,
    nonce: u32,
) {
    // 1. NONCE BOUND
    //
    // Out-of-range nonces would let the resolver mint resolutions the recipient cannot
    // self-discover, defeating the censorship-resistance argument for MAX_NONCE.
    assert(nonce < MAX_NONCE, "nonce out of range");

    // 2. RESOLVER KEY BINDING
    //
    // Prove that `resolver_private_key` is the discrete log of `resolver_public_key`.
    let derived_resolver_pk: Secp256k1 = Secp256k1::one().mul(resolver_private_key);
    assert(derived_resolver_pk.eq(resolver_public_key), "resolver pk mismatch");

    // 3. SHARED-SECRET SCALAR
    //
    // k = hash(DOM_SEP || day || nonce), folded into the K1 scalar field.
    let k: Secp256k1Scalar = field_digest_to_scalar(hash(fields_to_be_bytes([
        DOM_SEP__STEALTH_K,
        day as Field,
        nonce as Field,
    ])));

    // 4. SHARED-POINT AND SHARED-SECRET
    //
    // assert user_public_key is on curve
    // shared_point = user_public_key * (resolver_private_key * k)
    // shared_secret = field_digest_to_scalar(hash(shared_point.x || shared_point.y))
    user_public_key.validate_on_curve();
    let resolver_priv_fr: Secp256k1_Fr = resolver_private_key.into_bignum();
    let k_fr: Secp256k1_Fr = k.into_bignum();
    let combined_scalar: Secp256k1Scalar = Secp256k1Scalar::from_bignum(resolver_priv_fr * k_fr);
    let shared_point: Secp256k1 = user_public_key.mul(combined_scalar);
    let shared_secret: Secp256k1Scalar =
        field_digest_to_scalar(hash(point_to_be_bytes(shared_point)));

    // 5. RECIPIENT HASH
    //
    // recipient_hash = compute_stealth_recipient_hash(shared_secret, user_l2_address), the same
    // formula the L2 claim path uses. That hash takes the secret as a BN254 field, so the K1
    // shared secret is reduced mod p first; the L1-visible commitment is its 32-byte encoding.
    let field_secret: Field = scalar_to_field(shared_secret);
    let expected_recipient_hash: Field =
        compute_stealth_recipient_hash(field_secret, user_l2_address);
    assert_eq(
        expected_recipient_hash.to_be_bytes::<32>(),
        recipient_hash,
        "recipient_hash mismatch",
    );

    // 6. RECOVERY ADDRESS
    //
    // recovery_address = eth_address(user_public_key + G * shared_secret).
    let recovery_point: Secp256k1 = Secp256k1::evaluate_linear_expression(
        [Secp256k1::one()],
        [shared_secret],
        [user_public_key],
    );
    let recomputed_recovery_address: EthAddress = secp256k1_point_to_eth_address(recovery_point);
    assert_eq(
        recomputed_recovery_address.to_field(),
        recovery_address.to_field(),
        "recovery_address mismatch",
    );
}
