//! Stealth deposit resolution circuit.
//!
//! Run by a resolver during CCIP name resolution. Given the resolver's K1 private key, the
//! recipient's K1 public key, the recipient's L2 address, a `day` and a `nonce`, the resolver
//! computes a one-time `recipientHash` (the L1-visible deposit commitment) and a one-time
//! `recoveryAddress` (the EOA that may refund the StealthDeposit contract if no relayer sweeps),
//! and proves they were derived correctly.

mod helpers;

use aztec::protocol::{address::{AztecAddress, EthAddress}, hash::sha256_to_field};
use bigcurve::{BigCurve, curves::secp256k1::{Secp256k1, Secp256k1Scalar}};
use bignum::Secp256k1_Fr;
use oxide_lib::content_hash::compute_stealth_recipient_hash;

use crate::helpers::{
    DOM_SEP__STEALTH_K, field_digest_to_scalar, fields_to_be_bytes, K1Point, K1Scalar,
    point_to_be_bytes, secp256k1_point_to_eth_address,
};

/// Upper bound on nonces per (resolver, recipient, day).
pub global MAX_NONCE: u32 = 1_000_000;

struct ResolutionPublicInputs {
    recipient_hash: Field,
    recovery_address: EthAddress,
    user_public_key: K1Point,
    user_l2_address: AztecAddress,
    resolver_public_key: K1Point,
    day: u32,
}

fn validate_input(
    user_public_key: Secp256k1,
    resolver_private_key: Secp256k1Scalar,
    resolver_public_key: Secp256k1,
    nonce: u32,
) {
    // Validate keys are on curve.
    user_public_key.validate_on_curve();
    resolver_public_key.validate_on_curve();

    // Validate nonce bounds
    assert(nonce < MAX_NONCE, "nonce out of range");

    // Assert that `resolver_private_key` is the discrete log of `resolver_public_key`.
    let derived_resolver_pk = Secp256k1::one().mul(resolver_private_key);
    assert(derived_resolver_pk.eq(resolver_public_key), "resolver pk mismatch");
}

/// k = hash(DOM_SEP || day || nonce), folded into the K1 scalar field.
/// shared_point = user_public_key * (resolver_private_key * k)
/// shared_secret = hash(shared_point.x || shared_point.y)
// shared_secret is computed by sha256_to_field, so it will be in the range of the field.
fn compute_shared_secret(
    day: u32,
    nonce: u32,
    user_public_key: Secp256k1,
    resolver_private_key: Secp256k1Scalar,
) -> Field {
    let k = field_digest_to_scalar(sha256_to_field(fields_to_be_bytes([
        DOM_SEP__STEALTH_K,
        day as Field,
        nonce as Field,
    ])));
    let resolver_priv_fr: Secp256k1_Fr = resolver_private_key.into_bignum();
    let k_fr: Secp256k1_Fr = k.into_bignum();
    let combined_scalar = Secp256k1Scalar::from_bignum(resolver_priv_fr * k_fr);
    let shared_point = user_public_key.mul(combined_scalar);
    sha256_to_field(point_to_be_bytes(shared_point))
}

fn resolve(
    day: u32,
    user_public_key: Secp256k1,
    resolver_public_key: Secp256k1,
    user_l2_address: AztecAddress,
    resolver_private_key: Secp256k1Scalar,
    nonce: u32,
) -> (Field, EthAddress) {
    validate_input(
        user_public_key,
        resolver_private_key,
        resolver_public_key,
        nonce,
    );

    // Compute shared secret.
    //
    // k = hash(DOM_SEP || day || nonce), folded into the K1 scalar field.
    // shared_point = user_public_key * (resolver_private_key * k)
    // shared_secret = hash_to_scalar(hash(shared_point.x || shared_point.y))
    let shared_secret_as_field =
        compute_shared_secret(day, nonce, user_public_key, resolver_private_key);
    let shared_secret_as_scalar = field_digest_to_scalar(shared_secret_as_field);

    // Derive recipient hash.
    let recipient_hash = compute_stealth_recipient_hash(shared_secret_as_field, user_l2_address);

    // Derive recovery address.
    //
    // recovery_address = eth_address(user_public_key + G * shared_secret).
    let recovery_point = Secp256k1::evaluate_linear_expression(
        [Secp256k1::one()],
        [shared_secret_as_scalar],
        [user_public_key],
    );
    let recovery_address = secp256k1_point_to_eth_address(recovery_point);

    (recipient_hash, recovery_address)
}

/// Proves the resolver's commitment to a StealthDeposit contract.
/// External interface, uses `resolve` to compute the recipient hash and recovery address.
fn main(
    day: u32,
    user_public_key: K1Point,
    resolver_public_key: K1Point,
    user_l2_address: AztecAddress,
    resolver_private_key: K1Scalar,
    nonce: u32,
) -> pub ResolutionPublicInputs {
    let (recipient_hash, recovery_address) = resolve(
        day,
        user_public_key.to_secp256k1(),
        resolver_public_key.to_secp256k1(),
        user_l2_address,
        resolver_private_key.to_scalar(),
        nonce,
    );

    // Echo the inputs alongside the derived values so the full public-inputs vector is this struct.
    ResolutionPublicInputs {
        recipient_hash,
        recovery_address,
        user_public_key,
        user_l2_address,
        resolver_public_key,
        day,
    }
}

mod test {
    use crate::{helpers::{K1Point, K1Scalar}, main, MAX_NONCE, ResolutionPublicInputs};
    use aztec::protocol::address::{AztecAddress, EthAddress};
    use aztec::protocol::traits::{FromField, ToField};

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
        resolver_private_key: K1Scalar,
        nonce: u32,
    }

    impl Fixture {
        fn run(self) -> ResolutionPublicInputs {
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

    // Generated by https://gist.github.com/defkit/29e34b3101a879beccc7ad0a5ab4159f. A self-consistent valid resolution.
    fn valid() -> Fixture {
        Fixture {
            recipient_hash: [
                0, 186, 208, 140, 253, 22, 168, 122, 5, 90, 253, 173, 154, 57, 30, 153, 1, 70, 181,
                181, 15, 210, 121, 209, 37, 188, 17, 53, 112, 210, 199, 36,
            ],
            recovery_address: EthAddress::from_field(0xfd9df8ea9d7350063da52e60e7e1b6d78449786a),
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
            resolver_private_key: K1Scalar {
                scalar_hi: 0x1234567890abcdef1234567890abcdef,
                scalar_lo: 0x1234567890abcdef1234567890abcdef,
            },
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
