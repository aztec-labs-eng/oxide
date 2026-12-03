use crate::fq::Fq;
use crate::hash_to_curve::hash_to_curve;
use crate::vectors::{
    H2C_ABC, H2C_EMPTY, H2C_LONG, MSG, NOT_IN_SUBGROUP, P_BYTES, PK_X_C0_PLUS_P, SIG, SIG_X_PLUS_P,
    SK2_PK, SK_PK,
};
use crate::verify;

fn fq_from<let N: u32>(b: [u8; N], at: u32) -> Fq {
    let mut s = [0; 48];
    for i in 0..48 {
        s[i] = b[at + i];
    }
    Fq::from_bytes(s).1
}

unconstrained fn check_h2c<let N: u32>(msg: [u8; N], expected: [u8; 96]) {
    let dst = "QUUX-V01-CS02-with-BLS12381G1_XMD:SHA-256_SSWU_RO_".as_bytes();
    let (x, y) = hash_to_curve(msg, dst).to_affine();
    assert(x == fq_from(expected, 0));
    assert(y == fq_from(expected, 48));
}

#[test]
unconstrained fn h2c_rfc_empty() {
    check_h2c("".as_bytes(), H2C_EMPTY);
}

#[test]
unconstrained fn h2c_rfc_abc() {
    check_h2c("abc".as_bytes(), H2C_ABC);
}

#[test]
unconstrained fn h2c_rfc_long() {
    check_h2c("abcdef0123456789".as_bytes(), H2C_LONG);
}

#[test]
unconstrained fn valid_signature() {
    assert(verify(SK_PK, SIG, MSG));
}

#[test]
unconstrained fn wrong_message() {
    let mut msg = MSG;
    msg[0] ^= 1;
    assert(!verify(SK_PK, SIG, msg));
}

#[test]
unconstrained fn wrong_key() {
    assert(!verify(SK2_PK, SIG, MSG));
}

#[test]
unconstrained fn tampered_signature() {
    let mut sig = SIG;
    sig[47] ^= 1;
    assert(!verify(SK_PK, sig, MSG));
}

#[test]
unconstrained fn signature_off_curve() {
    let mut sig = SIG;
    sig[95] ^= 1;
    assert(!verify(SK_PK, sig, MSG));
}

#[test]
unconstrained fn signature_not_in_subgroup() {
    assert(!verify(SK_PK, NOT_IN_SUBGROUP, MSG));
}

#[test]
unconstrained fn zero_signature() {
    assert(!verify(SK_PK, [0; 96], MSG));
}

#[test]
unconstrained fn zero_key() {
    assert(!verify([0; 192], SIG, MSG));
}

#[test]
unconstrained fn key_off_curve() {
    let mut pk = SK_PK;
    pk[191] ^= 1;
    assert(!verify(pk, SIG, MSG));
}

#[test]
unconstrained fn signature_coordinate_not_reduced() {
    assert(!verify(SK_PK, SIG_X_PLUS_P, MSG));
    let mut sig = SIG;
    for i in 0..48 {
        sig[i] = P_BYTES[i];
    }
    assert(!verify(SK_PK, sig, MSG));
}

#[test]
unconstrained fn key_coordinate_not_reduced() {
    assert(!verify(PK_X_C0_PLUS_P, SIG, MSG));
}
