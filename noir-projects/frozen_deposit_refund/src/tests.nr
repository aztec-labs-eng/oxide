use std::embedded_curve_ops::{EmbeddedCurvePoint, EmbeddedCurveScalar};

use schnorr::assert_valid_signature;

#[test]
fn ts_signature_verifies() {
    // Pinned regression vector: a signature produced by `signFrozenDepositRefundAuth` (see
    // `yarn-project/oxide-client/src/refund_signature.ts`) for a fixed deterministic input
    // (captured in `refund_signature.test.ts`). If this test fails, the TS signer and this
    // Noir lib disagree on the challenge construction or the DST constant.
    let pk = EmbeddedCurvePoint {
        x: 0x1e80aee3834e1297b47c859a4a26339b5c7c4c4096342b360e2b7ba402d1873e,
        y: 0x0e3faf018f2e20f0811785d35bd8491f32e42833ede83ca1a5f3e1975ce7e25e,
    };
    let sig_s = EmbeddedCurveScalar::new(
        0x4725860cfeb12223897cf4042f864271,
        0x2b7280732434a5afe115a680db26c10d,
    );
    let sig_e = EmbeddedCurveScalar::new(
        0x2b41f1bae5a6829b07ef85ff8ba1e0a1,
        0x145bf15869b5a158874e338b836ce0eb,
    );
    let auth_message: Field = 0x27fd7f4197471ec4d36d98f40237a606d3230647ce9da49d3677af9cde2e1d1f;
    assert_valid_signature(pk, (sig_s, sig_e), auth_message);
}
