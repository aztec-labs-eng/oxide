use std::embedded_curve_ops::{EmbeddedCurvePoint, EmbeddedCurveScalar};

use schnorr::assert_valid_signature;

#[test]
fn ts_signature_verifies() {
    // Pinned regression vector: a signature produced by `signUnprocessedDepositRefundAuth` (see
    // `yarn-project/oxide-client/src/refund_signature.ts`) for a fixed deterministic input
    // (captured in `refund_signature.test.ts`). If this test fails, the TS signer and this
    // Noir lib disagree on the challenge construction or the DST constant.
    let pk = EmbeddedCurvePoint {
        x: 0x1e80aee3834e1297b47c859a4a26339b5c7c4c4096342b360e2b7ba402d1873e,
        y: 0x0e3faf018f2e20f0811785d35bd8491f32e42833ede83ca1a5f3e1975ce7e25e,
    };
    let sig_s = EmbeddedCurveScalar::new(
        0xecf1d200525944a62b733c291abfd8ea,
        0x1e12bfd027f5c6e224afee69fdc0bf83,
    );
    let sig_e = EmbeddedCurveScalar::new(
        0xf5c6c463fd075b7ca71c6787a555d0ef,
        0x0a6c2e9b1f75ca066e58dbbcad715fc2,
    );
    let auth_message: Field = 0x1c80d326abed40cf530721ed43f480ea526ecee5c915a3a76c34da023b5d115e;
    assert_valid_signature(pk, (sig_s, sig_e), auth_message);
}
