use std::embedded_curve_ops::{EmbeddedCurvePoint, EmbeddedCurveScalar};

use schnorr::assert_valid_signature;

#[test]
fn ts_signature_verifies() {
    // Pinned regression vector: a signature produced by `signFrozenNotesRefundAuth` (see
    // `yarn-project/oxide-client/src/refund_signature.ts`) for a fixed deterministic input
    // (captured in `refund_signature.test.ts`). If this test fails, the TS signer and this
    // Noir lib disagree on the challenge construction or the DST constant.
    let pk = EmbeddedCurvePoint {
        x: 0x1e80aee3834e1297b47c859a4a26339b5c7c4c4096342b360e2b7ba402d1873e,
        y: 0x0e3faf018f2e20f0811785d35bd8491f32e42833ede83ca1a5f3e1975ce7e25e,
    };
    let sig_s = EmbeddedCurveScalar::new(
        0x6a1dd97eb78ccc24b60bd53321cb429e,
        0x2ba20f83a2def7338dfa653199c04c06,
    );
    let sig_e = EmbeddedCurveScalar::new(
        0xb153a8fceb0a892b58626323643da58c,
        0x24d6adb66f60e0431989b72b59ad0b1f,
    );
    let auth_message: Field = 0x18380a3a4dec4daa04fe30592fa1f43bce1fb7e07fbcf136954ce1d9ce76cf98;
    assert_valid_signature(pk, (sig_s, sig_e), auth_message);
}
