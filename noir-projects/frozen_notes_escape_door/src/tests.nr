use std::embedded_curve_ops::{EmbeddedCurvePoint, EmbeddedCurveScalar};

use schnorr::assert_valid_signature;

#[test]
fn ts_signature_verifies() {
    // Pinned regression vector: a signature produced by `signFrozenNotesRefundAuth` (see
    // `yarn-project/oxide-client/src/escape_door_signature.ts`) for a fixed deterministic input
    // (captured in `escape_door_signature.test.ts`). If this test fails, the TS signer and this
    // Noir lib disagree on the challenge construction or the DST constant.
    let pk = EmbeddedCurvePoint {
        x: 0x1e80aee3834e1297b47c859a4a26339b5c7c4c4096342b360e2b7ba402d1873e,
        y: 0x0e3faf018f2e20f0811785d35bd8491f32e42833ede83ca1a5f3e1975ce7e25e,
    };
    let sig_s = EmbeddedCurveScalar::new(
        0x2ba573d5a8f748f125a55b9e78601f36,
        0x2ae12fec3bd6f6a283dcc88172d49dc0,
    );
    let sig_e = EmbeddedCurveScalar::new(
        0xa1b652c52a104f9ab64c7cb24b368684,
        0x01b64a2322421b495d63c34918c2b93f,
    );
    let auth_message: Field = 0x28e7dbbb7c0bfe8c6bf39bb9ab350ffb487ba618f826397e14591933a2d2d580;
    assert_valid_signature(pk, (sig_s, sig_e), auth_message);
}
