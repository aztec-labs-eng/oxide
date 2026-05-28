use std::embedded_curve_ops::{EmbeddedCurvePoint, EmbeddedCurveScalar};

use schnorr::assert_valid_signature;

#[test]
fn ts_signature_verifies() {
    // Pinned regression vector: a signature produced by `signUnprocessedMessageRefundAuth` (see
    // `yarn-project/oxide-client/src/escape_door_signature.ts`) for a fixed deterministic input
    // (captured in `escape_door_signature.test.ts`). If this test fails, the TS signer and this
    // Noir lib disagree on the challenge construction or the DST constant.
    let pk = EmbeddedCurvePoint {
        x: 0x1e80aee3834e1297b47c859a4a26339b5c7c4c4096342b360e2b7ba402d1873e,
        y: 0x0e3faf018f2e20f0811785d35bd8491f32e42833ede83ca1a5f3e1975ce7e25e,
    };
    let sig_s = EmbeddedCurveScalar::new(
        0x9835ac6908f101d51fcafa1f69c3ed90,
        0x25f68a16e3d5558f41a12400803f7046,
    );
    let sig_e = EmbeddedCurveScalar::new(
        0x8668cd597813ef859caad71eba780eaf,
        0x1f72d98406accbe960f28f35c5a85310,
    );
    let auth_message: Field = 0x2d4696dff604789748f9187ed7154e1cf27a254dfc99bebaaa1797964b9cbfe1;
    assert_valid_signature(pk, (sig_s, sig_e), auth_message);
}
