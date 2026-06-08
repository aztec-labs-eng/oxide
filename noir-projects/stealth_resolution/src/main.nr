//! Stealth deposit resolution circuit.
//!
//! Run by a resolver during CCIP name resolution. Given the resolver's K1 private key, the
//! recipient's K1 public key, the recipient's L2 address, a `day` and a `nonce`, the resolver
//! computes a one-time `recipientHash` (the L1-visible deposit commitment) and a one-time
//! `recoveryAddress` (the EOA that may refund the StealthDeposit contract if no relayer sweeps),
//! and proves they were derived correctly.

mod helpers;

use asserted_token_lib::content_hash::compute_stealth_recipient_hash;
use aztec::protocol::address::{AztecAddress, EthAddress};
use bigcurve::{BigCurve, curves::secp256k1::{Secp256k1, Secp256k1Scalar}};
use bignum::Secp256k1_Fr;

use crate::helpers::{
    DOM_SEP__STEALTH_K, field_digest_to_scalar, fields_to_be_bytes, hash, K1Point,
    point_to_be_bytes, scalar_to_field, secp256k1_point_to_eth_address,
};

/// Upper bound on nonces per (resolver, recipient, day).
pub global MAX_NONCE: u32 = 1_000_000;

/// The resolver's commitment to a StealthDeposit contract: the L1-visible deposit commitment and
/// the EOA that may refund the contract if no relayer sweeps. Both are derived from the shared
/// secret and exposed as the circuit's public outputs.
pub struct Resolution {
    pub recipient_hash: Field,
    pub recovery_address: EthAddress,
}

/// Proves the resolver's commitment to a StealthDeposit contract and returns the derived
/// `recipientHash` and `recoveryAddress`.
/// 1. Lift both public keys from their lo/hi halves and assert they are on curve.
/// 2. Assert the nonce is in range.
/// 3. Assert the resolver's private key is the discrete log of its public key.
/// 4. Compute the shared secret.
/// 5. Derive the recipient hash.
/// 6. Derive the recovery address.
fn main(
    day: pub u32,
    user_public_key: pub K1Point,
    resolver_public_key: pub K1Point,
    user_l2_address: pub AztecAddress,
    resolver_private_key: Secp256k1Scalar,
    nonce: u32,
) -> pub Resolution {
    // 1. LIFT PUBLIC KEYS AND VALIDATE ON CURVE
    //
    // `to_secp256k1` asserts each coordinate is a canonical field element; `validate_on_curve`
    // then asserts the point satisfies the curve equation, which also rules out (0, 0). The point
    // at infinity has no lo/hi representation, so there is no separate infinity case to reject.
    let user_public_key: Secp256k1 = user_public_key.to_secp256k1();
    let resolver_public_key: Secp256k1 = resolver_public_key.to_secp256k1();
    user_public_key.validate_on_curve();
    resolver_public_key.validate_on_curve();

    // 2. NONCE BOUND
    assert(nonce < MAX_NONCE, "nonce out of range");

    // 3. RESOLVER KEY BINDING
    //
    // Assert that `resolver_private_key` is the discrete log of `resolver_public_key`.
    // The private key's limbs are validated in the mul operation.
    let derived_resolver_pk: Secp256k1 = Secp256k1::one().mul(resolver_private_key);
    assert(derived_resolver_pk.eq(resolver_public_key), "resolver pk mismatch");

    // 4. COMPUTE SHARED-SECRET
    //
    // k = hash(DOM_SEP || day || nonce), folded into the K1 scalar field.
    // shared_point = user_public_key * (resolver_private_key * k)
    // shared_secret = hash_to_scalar(hash(shared_point.x || shared_point.y))
    let k: Secp256k1Scalar = field_digest_to_scalar(hash(fields_to_be_bytes([
        DOM_SEP__STEALTH_K,
        day as Field,
        nonce as Field,
    ])));
    let resolver_priv_fr: Secp256k1_Fr = resolver_private_key.into_bignum();
    let k_fr: Secp256k1_Fr = k.into_bignum();
    let combined_scalar: Secp256k1Scalar = Secp256k1Scalar::from_bignum(resolver_priv_fr * k_fr);
    let shared_point: Secp256k1 = user_public_key.mul(combined_scalar);
    let shared_secret: Secp256k1Scalar =
        field_digest_to_scalar(hash(point_to_be_bytes(shared_point)));

    // 5. DERIVE RECIPIENT HASH
    //
    // recipient_hash = compute_stealth_recipient_hash(shared_secret, user_l2_address).

    // shared_secret is computed by sha256_to_field, so it will be in the range of the field.
    let secret_as_field: Field = scalar_to_field(shared_secret);

    let recipient_hash: Field = compute_stealth_recipient_hash(secret_as_field, user_l2_address);

    // 6. DERIVE RECOVERY ADDRESS
    //
    // recovery_address = eth_address(user_public_key + G * shared_secret).
    let recovery_point: Secp256k1 = Secp256k1::evaluate_linear_expression(
        [Secp256k1::one()],
        [shared_secret],
        [user_public_key],
    );
    let recovery_address: EthAddress = secp256k1_point_to_eth_address(recovery_point);

    Resolution { recipient_hash, recovery_address }
}

mod test {
    use crate::{helpers::K1Point, main, MAX_NONCE, Resolution};
    use aztec::protocol::address::{AztecAddress, EthAddress};
    use aztec::protocol::traits::{FromField, ToField};
    use bigcurve::curves::secp256k1::Secp256k1Scalar;
    use bignum::{BigNum, Secp256k1_Fr};

    // A complete, self-consistent set of circuit inputs together with the resolution it should
    // produce. `valid()` returns the canonical vector; each negative test starts from it and
    // corrupts exactly one field.
    struct Fixture {
        recipient_hash: [u8; 32],
        recovery_address: EthAddress,
        day: u32,
        user_public_key: K1Point,
        resolver_public_key: K1Point,
        user_l2_address: AztecAddress,
        resolver_private_key: Secp256k1Scalar,
        nonce: u32,
    }

    impl Fixture {
        fn run(self) -> Resolution {
            main(
                self.day,
                self.user_public_key,
                self.resolver_public_key,
                self.user_l2_address,
                self.resolver_private_key,
                self.nonce,
            )
        }
    }

    // Generated by /tmp/gen_noir_test.py. A self-consistent valid resolution.
    fn valid() -> Fixture {
        Fixture {
            recipient_hash: [
                0, 221, 189, 60, 103, 11, 34, 116, 148, 254, 66, 92, 169, 78, 112, 228, 135, 73,
                212, 177, 214, 102, 92, 87, 70, 188, 52, 68, 22, 214, 22, 38,
            ],
            recovery_address: EthAddress::from_field(0x8848b62aac5ca4598f90ff9abb250fe8d4b24f19),
            day: 20000,
            user_public_key: K1Point {
                xhi: 0x88e2ddeb04657dbd0edadf9c1f98da3b,
                xlo: 0x3895faa1f00527934dd35d17542ffe9b,
                yhi: 0x1e7640d7737e24e36d208effb77e86af,
                ylo: 0xfe670a9a497aa7fb52bf4e687a17fff4,
            },
            resolver_public_key: K1Point {
                xhi: 0xbb50e2d89a4ed70663d080659fe0ad4b,
                xlo: 0x9bc3e06c17a227433966cb59ceee020d,
                yhi: 0xecddbf6e00192011648d13b1c00af770,
                ylo: 0xc0c1bb609d4d3a5c98a43772e0e18ef4,
            },
            user_l2_address: AztecAddress::from_field(
                0x0ead00000000000000000000000000000000000000000000000000000000bee0,
            ),
            resolver_private_key: Secp256k1Scalar::from_bignum(Secp256k1_Fr::from_limbs([
                0x34567890abcdef1234567890abcdef,
                0x567890abcdef1234567890abcdef12,
                0x1234,
            ])),
            nonce: 42,
        }
    }

    #[test]
    fn generated_valid_resolution() {
        let f = valid();
        let resolution = f.run();
        assert_eq(resolution.recipient_hash.to_be_bytes::<32>(), f.recipient_hash);
        assert_eq(resolution.recovery_address.to_field(), f.recovery_address.to_field());
    }

    #[test(should_fail_with = "nonce out of range")]
    fn nonce_at_max_is_rejected() {
        let mut f = valid();
        f.nonce = MAX_NONCE;
        let _ = f.run();
    }

    #[test(should_fail_with = "resolver pk mismatch")]
    fn resolver_public_key_must_match_private_key() {
        let mut f = valid();
        // A valid on-curve point, but not G * resolver_private_key.
        f.resolver_public_key = f.user_public_key;
        let _ = f.run();
    }
}
