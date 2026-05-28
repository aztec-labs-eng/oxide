use std::embedded_curve_ops::{EmbeddedCurvePoint, EmbeddedCurveScalar};

use schnorr::assert_valid_signature;

#[test]
fn ts_signature_verifies() {
    // Pinned regression vector: a signature produced by `signFrozenMessageRefundAuth` (see
    // `yarn-project/oxide-client/src/escape_door_signature.ts`) for a fixed deterministic input
    // (captured in `escape_door_signature.test.ts`). If this test fails, the TS signer and this
    // Noir lib disagree on the challenge construction or the DST constant.
    let pk = EmbeddedCurvePoint {
        x: 0x1e80aee3834e1297b47c859a4a26339b5c7c4c4096342b360e2b7ba402d1873e,
        y: 0x0e3faf018f2e20f0811785d35bd8491f32e42833ede83ca1a5f3e1975ce7e25e,
    };
    let sig_s = EmbeddedCurveScalar::new(
        0x10e4130e2a1d3a08b40788bcca8eb9ad,
        0x1430a727750dcc0caf0c68136b724f2e,
    );
    let sig_e = EmbeddedCurveScalar::new(
        0x743e11a2690147cc5b431d4b012d5489,
        0x095028cafab6c75416524d4e30bdc00b,
    );
    let auth_message: Field = 0x04b5dc95a45b664b384172bfdf07d2abe57a6f5cc06fa8e1b75416f3e011024f;
    assert_valid_signature(pk, (sig_s, sig_e), auth_message);
}
