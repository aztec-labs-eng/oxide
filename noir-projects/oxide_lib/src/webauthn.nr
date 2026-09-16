//! In-circuit verification of a WebAuthn assertion made by a P-256 passkey.
//!
//! A WebAuthn authenticator signs `sha256(authenticatorData || sha256(clientDataJSON))` and `clientDataJSON` carries
//! the challenge the relying party supplied, base64url-encoded without padding. The caller gives the message it wants
//! authorized as the challenge, so a valid assertion proves that the passkey holder approved that exact message.
//!
//! The verifier also requires the user-presence and the user-verification flags in `authenticatorData`. The assertion
//! must therefore come from a ceremony that the authenticator gated behind a biometric or a PIN.

use base64::BASE64_URL_ENCODER;
use sha256::sha256_var;

use crate::account_address::PasskeyPublicKey;
use crate::constants::{
    WEBAUTHN_AUTHENTICATOR_DATA_LEN, WEBAUTHN_CHALLENGE_LEN, WEBAUTHN_CHALLENGE_OFFSET, WEBAUTHN_FLAG_USER_PRESENT,
    WEBAUTHN_FLAG_USER_VERIFIED, WEBAUTHN_FLAGS_OFFSET, WEBAUTHN_MAX_CLIENT_DATA_JSON_LEN,
};

pub struct WebAuthnAuth {
    pub authenticator_data: [u8; WEBAUTHN_AUTHENTICATOR_DATA_LEN],
    /// Zero-padded past `client_data_json_len`.
    pub client_data_json: [u8; WEBAUTHN_MAX_CLIENT_DATA_JSON_LEN],
    pub client_data_json_len: u32,
    /// P-256 ECDSA signature, `r || s`, 32 big-endian bytes each.
    pub signature: [u8; 64],
}

/// Assert that `auth` is a valid WebAuthn assertion by `passkey` over `challenge`.
pub fn assert_valid_webauthn_signature(passkey: PasskeyPublicKey, challenge: Field, auth: WebAuthnAuth) {
    // The prover supplies `client_data_json_len`. The challenge bytes that the circuit compares below must be inside
    // the hashed prefix, or a signature over any short JSON would authorize any challenge. Real authenticators never
    // emit a JSON this short; the bound makes the argument hold without that assumption. `sha256_var` asserts the
    // upper bound itself.
    assert(
        auth.client_data_json_len >= WEBAUTHN_CHALLENGE_OFFSET + WEBAUTHN_CHALLENGE_LEN,
        "clientDataJSON is too short",
    );

    // The signature alone proves only that somebody holds the passkey. The user-verification flag proves that the
    // authenticator released the assertion only after a biometric or a PIN check, and the user-presence flag proves
    // that a person completed the ceremony.
    let required_flags = WEBAUTHN_FLAG_USER_PRESENT | WEBAUTHN_FLAG_USER_VERIFIED;
    assert_eq(
        auth.authenticator_data[WEBAUTHN_FLAGS_OFFSET] & required_flags,
        required_flags,
        "WebAuthn assertion lacks user presence or user verification",
    );

    let challenge_bytes: [u8; 32] = challenge.to_be_bytes();
    let challenge_base64: [u8; WEBAUTHN_CHALLENGE_LEN] = BASE64_URL_ENCODER::encode(challenge_bytes);
    for i in 0..WEBAUTHN_CHALLENGE_LEN {
        assert_eq(
            auth.client_data_json[WEBAUTHN_CHALLENGE_OFFSET + i],
            challenge_base64[i],
            "clientDataJSON challenge does not match the expected challenge",
        );
    }

    let client_data_json_hash: [u8; 32] = sha256_var(auth.client_data_json, auth.client_data_json_len as u64);

    let mut signed_data: [u8; WEBAUTHN_AUTHENTICATOR_DATA_LEN + 32] = [0; WEBAUTHN_AUTHENTICATOR_DATA_LEN + 32];
    for i in 0..WEBAUTHN_AUTHENTICATOR_DATA_LEN {
        signed_data[i] = auth.authenticator_data[i];
    }
    for i in 0..32 {
        signed_data[WEBAUTHN_AUTHENTICATOR_DATA_LEN + i] = client_data_json_hash[i];
    }
    let hashed_data = sha256_var(signed_data, (WEBAUTHN_AUTHENTICATOR_DATA_LEN + 32) as u64);

    assert(
        std::ecdsa_secp256r1::verify_signature(passkey.x, passkey.y, auth.signature, hashed_data),
        "invalid WebAuthn signature",
    );
}

mod tests {
    use crate::account_address::PasskeyPublicKey;
    use crate::constants::WEBAUTHN_MAX_CLIENT_DATA_JSON_LEN;
    use super::{assert_valid_webauthn_signature, WebAuthnAuth};

    // Pinned vector made with the stub P-256 passkey (`@noble/curves`) in `yarn-project/deploy-lib`, see
    // `passkey_test_account/stub_passkey_signer.test.ts`. If this test fails, the TS signer and this verifier disagree on
    // the assertion layout.
    global TEST_PASSKEY: PasskeyPublicKey = PasskeyPublicKey {
        x: [
            0xd8, 0xcd, 0x12, 0xea, 0x5c, 0x67, 0xf2, 0xf8, 0xa0, 0x0c, 0x11, 0x24, 0x89, 0x3e, 0xdc, 0xfa, 0x67, 0x54,
            0xc4, 0xd6, 0xce, 0xde, 0x6b, 0xe1, 0x3b, 0xdf, 0x22, 0x95, 0xc8, 0x10, 0xa9, 0x7f,
        ],
        y: [
            0xa5, 0xa8, 0x9d, 0x2d, 0x2a, 0x36, 0x0c, 0x0c, 0xa9, 0xa4, 0xd6, 0xc7, 0xc9, 0xed, 0x4b, 0x28, 0xd3, 0xe1,
            0x99, 0xd6, 0x62, 0x7f, 0x2e, 0x69, 0x6d, 0x68, 0x9c, 0x31, 0x0a, 0x5b, 0x0f, 0x48,
        ],
    };
    global TEST_CHALLENGE: Field = 0x18380a3a4dec4daa04fe30592fa1f43bce1fb7e07fbcf136954ce1d9ce76cf98;
    global TEST_AUTHENTICATOR_DATA: [u8; 37] = [
        0x06, 0xcc, 0x72, 0xc2, 0xe6, 0x6c, 0xe5, 0x75, 0x4e, 0xa5, 0x79, 0x2b, 0xa3, 0x91, 0x9b, 0x3e, 0x49, 0x35,
        0xe7, 0x01, 0x9a, 0x17, 0x23, 0xe2, 0x5c, 0xab, 0xde, 0x11, 0x34, 0xef, 0xc6, 0xf9, 0x05, 0x00, 0x00, 0x00,
        0x07,
    ];
    // `{"type":"webauthn.get","challenge":"GDgKOk3sTaoE_jBZL6H0O84ft-B_vPE2lUzh2c52z5g","origin":"https://stub.passkey.test","crossOrigin":false}`
    global TEST_CLIENT_DATA_JSON_LEN: u32 = 138;
    global TEST_CLIENT_DATA_JSON: [u8; 138] = [
        0x7b, 0x22, 0x74, 0x79, 0x70, 0x65, 0x22, 0x3a, 0x22, 0x77, 0x65, 0x62, 0x61, 0x75, 0x74, 0x68, 0x6e, 0x2e,
        0x67, 0x65, 0x74, 0x22, 0x2c, 0x22, 0x63, 0x68, 0x61, 0x6c, 0x6c, 0x65, 0x6e, 0x67, 0x65, 0x22, 0x3a, 0x22,
        0x47, 0x44, 0x67, 0x4b, 0x4f, 0x6b, 0x33, 0x73, 0x54, 0x61, 0x6f, 0x45, 0x5f, 0x6a, 0x42, 0x5a, 0x4c, 0x36,
        0x48, 0x30, 0x4f, 0x38, 0x34, 0x66, 0x74, 0x2d, 0x42, 0x5f, 0x76, 0x50, 0x45, 0x32, 0x6c, 0x55, 0x7a, 0x68,
        0x32, 0x63, 0x35, 0x32, 0x7a, 0x35, 0x67, 0x22, 0x2c, 0x22, 0x6f, 0x72, 0x69, 0x67, 0x69, 0x6e, 0x22, 0x3a,
        0x22, 0x68, 0x74, 0x74, 0x70, 0x73, 0x3a, 0x2f, 0x2f, 0x73, 0x74, 0x75, 0x62, 0x2e, 0x70, 0x61, 0x73, 0x73,
        0x6b, 0x65, 0x79, 0x2e, 0x74, 0x65, 0x73, 0x74, 0x22, 0x2c, 0x22, 0x63, 0x72, 0x6f, 0x73, 0x73, 0x4f, 0x72,
        0x69, 0x67, 0x69, 0x6e, 0x22, 0x3a, 0x66, 0x61, 0x6c, 0x73, 0x65, 0x7d,
    ];
    global TEST_SIGNATURE: [u8; 64] = [
        0xcc, 0x37, 0x3c, 0x50, 0x5a, 0x3e, 0x68, 0x9a, 0x64, 0xd0, 0x54, 0x8f, 0x07, 0x66, 0xe6, 0xf5, 0xf3, 0x68,
        0xd1, 0x57, 0x0f, 0xe0, 0x38, 0x19, 0xd8, 0x18, 0xb9, 0xee, 0xb0, 0x77, 0x53, 0x1a, 0x61, 0xe5, 0x9a, 0x8c,
        0x9c, 0x0c, 0x7e, 0x38, 0xcb, 0xee, 0x29, 0x6f, 0x44, 0xdf, 0x3b, 0xe1, 0x8d, 0xec, 0x79, 0x6c, 0x3c, 0x01,
        0x23, 0xed, 0xc9, 0xd1, 0xee, 0x89, 0x92, 0xf0, 0x03, 0xd9,
    ];

    fn test_auth() -> WebAuthnAuth {
        let mut client_data_json: [u8; WEBAUTHN_MAX_CLIENT_DATA_JSON_LEN] = [0; WEBAUTHN_MAX_CLIENT_DATA_JSON_LEN];
        for i in 0..TEST_CLIENT_DATA_JSON_LEN {
            client_data_json[i] = TEST_CLIENT_DATA_JSON[i];
        }
        WebAuthnAuth {
            authenticator_data: TEST_AUTHENTICATOR_DATA,
            client_data_json,
            client_data_json_len: TEST_CLIENT_DATA_JSON_LEN,
            signature: TEST_SIGNATURE,
        }
    }

    #[test]
    fn ts_assertion_verifies() {
        assert_valid_webauthn_signature(TEST_PASSKEY, TEST_CHALLENGE, test_auth());
    }

    #[test(should_fail_with = "clientDataJSON challenge does not match the expected challenge")]
    fn rejects_other_challenge() {
        assert_valid_webauthn_signature(TEST_PASSKEY, TEST_CHALLENGE + 1, test_auth());
    }

    #[test(should_fail_with = "invalid WebAuthn signature")]
    fn rejects_tampered_signature() {
        let mut auth = test_auth();
        auth.signature[0] = auth.signature[0] ^ 0x01;
        assert_valid_webauthn_signature(TEST_PASSKEY, TEST_CHALLENGE, auth);
    }

    #[test(should_fail_with = "invalid WebAuthn signature")]
    fn rejects_tampered_authenticator_data() {
        let mut auth = test_auth();
        auth.authenticator_data[36] = 0x08;
        assert_valid_webauthn_signature(TEST_PASSKEY, TEST_CHALLENGE, auth);
    }

    #[test(should_fail_with = "WebAuthn assertion lacks user presence or user verification")]
    fn rejects_assertion_without_user_verification() {
        let mut auth = test_auth();
        // Pinned flags are 0x05 (user present and user verified). Keep user presence only.
        auth.authenticator_data[32] = 0x01;
        assert_valid_webauthn_signature(TEST_PASSKEY, TEST_CHALLENGE, auth);
    }

    #[test(should_fail_with = "WebAuthn assertion lacks user presence or user verification")]
    fn rejects_assertion_without_user_presence() {
        let mut auth = test_auth();
        // Keep user verification only.
        auth.authenticator_data[32] = 0x04;
        assert_valid_webauthn_signature(TEST_PASSKEY, TEST_CHALLENGE, auth);
    }

    #[test(should_fail_with = "invalid WebAuthn signature")]
    fn rejects_other_passkey() {
        let mut other = TEST_PASSKEY;
        other.x[0] = other.x[0] ^ 0x01;
        assert_valid_webauthn_signature(other, TEST_CHALLENGE, test_auth());
    }
}
