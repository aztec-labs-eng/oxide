//! Stealth deposit resolution circuit.
//!
//! Run by a resolver during CCIP name resolution. Given the resolver's K1 private key, the
//! recipient's K1 public key, the recipient's L2 address, a `day` and a `nonce`, the resolver
//! computes a one-time `recipientHash` (the L1-visible deposit commitment) and a one-time
//! `recoveryAddress` (the EOA that may refund the StealthDeposit contract if no relayer sweeps),
//! and proves they were derived correctly.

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
/// 1. Assert the public keys are not infinity.
/// 2. Assert the nonce is in range.
/// 3. Assert the resolver's private key is the discrete log of its public key.
/// 4. Assert the user public key is on curve.
/// 5. Assert the recipient hash is equal to the expected value.
/// 6. Assert the recovery address is equal to the expected value.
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
    // 1. ASSERT PUBLIC KEYS ARE NOT INFINITY
    assert(!user_public_key.is_infinity(), "user public key is infinity");
    assert(!resolver_public_key.is_infinity(), "resolver public key is infinity");

    // 2. NONCE BOUND
    assert(nonce < MAX_NONCE, "nonce out of range");

    // 3. RESOLVER KEY BINDING
    //
    // Assert that `resolver_private_key` is the discrete log of `resolver_public_key`.
    // The private key's limbs are validated in the mul operation.
    let derived_resolver_pk: Secp256k1 = Secp256k1::one().mul(resolver_private_key);
    assert(derived_resolver_pk.eq(resolver_public_key), "resolver pk mismatch");

    // 4. COMPUTE SHARED-SECRET AND VALIDATE USER PUBLIC KEY
    //
    // Assert user_public_key is on curve.
    // k = hash(DOM_SEP || day || nonce), folded into the K1 scalar field.
    // shared_point = user_public_key * (resolver_private_key * k)
    // shared_secret = hash_to_scalar(hash(shared_point.x || shared_point.y))
    user_public_key.validate_on_curve();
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

    // 5. VALIDATE RECIPIENT HASH
    //
    // recipient_hash = compute_stealth_recipient_hash(shared_secret, user_l2_address), assert it equals the expected value.

    // shared_secret is computed by sha256_to_field, so it will be in the range of the field.
    let secret_as_field: Field = scalar_to_field(shared_secret);

    let expected_recipient_hash: Field =
        compute_stealth_recipient_hash(secret_as_field, user_l2_address);
    assert_eq(
        expected_recipient_hash.to_be_bytes::<32>(),
        recipient_hash,
        "recipient_hash mismatch",
    );

    // 6. VALIDATE RECOVERY ADDRESS
    //
    // recovery_address = eth_address(user_public_key + G * shared_secret), assert it equals the expected value.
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

mod test {
    use crate::{main, MAX_NONCE};
    use aztec::protocol::address::{AztecAddress, EthAddress};
    use aztec::protocol::traits::FromField;
    use bigcurve::curves::secp256k1::{Secp256k1, Secp256k1Scalar};
    use bignum::{BigNum, Secp256k1_Fq, Secp256k1_Fr};

    // A complete, self-consistent set of circuit inputs. `valid()` returns the canonical vector;
    // each negative test starts from it and corrupts exactly one field.
    struct Fixture {
        recipient_hash: [u8; 32],
        recovery_address: EthAddress,
        day: u32,
        user_public_key: Secp256k1,
        resolver_public_key: Secp256k1,
        user_l2_address: AztecAddress,
        resolver_private_key: Secp256k1Scalar,
        nonce: u32,
    }

    impl Fixture {
        fn run(self) {
            main(
                self.recipient_hash,
                self.recovery_address,
                self.day,
                self.user_public_key,
                self.resolver_public_key,
                self.user_l2_address,
                self.resolver_private_key,
                self.nonce,
            );
        }
    }

    // Generated by https://gist.github.com/defkit/67e69123d56f47abcd869d2a07ed8155.
    fn valid() -> Fixture {
        Fixture {
            recipient_hash: [
                0, 15, 146, 173, 18, 52, 11, 179, 90, 158, 248, 243, 126, 158, 153, 213, 93, 36,
                210, 228, 167, 3, 13, 134, 11, 46, 100, 3, 70, 82, 194, 241,
            ],
            recovery_address: EthAddress::from_field(0x9e7e2aa008893e1c9d3ecf15299d6b2ac37bc4ae),
            day: 20000,
            user_public_key: Secp256k1 {
                x: Secp256k1_Fq::from_limbs([
                    0x95faa1f00527934dd35d17542ffe9b,
                    0xddeb04657dbd0edadf9c1f98da3b38,
                    0x88e2,
                ]),
                y: Secp256k1_Fq::from_limbs([
                    0x670a9a497aa7fb52bf4e687a17fff4,
                    0x40d7737e24e36d208effb77e86affe,
                    0x1e76,
                ]),
                is_infinity: false,
            },
            resolver_public_key: Secp256k1 {
                x: Secp256k1_Fq::from_limbs([
                    0xc3e06c17a227433966cb59ceee020d,
                    0xe2d89a4ed70663d080659fe0ad4b9b,
                    0xbb50,
                ]),
                y: Secp256k1_Fq::from_limbs([
                    0xc1bb609d4d3a5c98a43772e0e18ef4,
                    0xbf6e00192011648d13b1c00af770c0,
                    0xecdd,
                ]),
                is_infinity: false,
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
        valid().run();
    }

    #[test(should_fail_with = "nonce out of range")]
    fn nonce_at_max_is_rejected() {
        let mut f = valid();
        f.nonce = MAX_NONCE;
        f.run();
    }

    #[test(should_fail_with = "resolver pk mismatch")]
    fn resolver_public_key_must_match_private_key() {
        let mut f = valid();
        // A valid on-curve point, but not G * resolver_private_key.
        f.resolver_public_key = f.user_public_key;
        f.run();
    }

    #[test(should_fail_with = "recipient_hash mismatch")]
    fn tampered_recipient_hash_is_rejected() {
        let mut f = valid();
        f.recipient_hash[0] ^= 1;
        f.run();
    }

    #[test(should_fail_with = "recovery_address mismatch")]
    fn tampered_recovery_address_is_rejected() {
        let mut f = valid();
        f.recovery_address = EthAddress::from_field(0);
        f.run();
    }
}
