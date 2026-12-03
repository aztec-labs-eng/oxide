mod consts;
mod curve;
mod fq;
mod hash_to_curve;
mod pairing;
mod tower;
mod vectors;
mod tests;

use consts::{FOUR, FOUR_XI, G2_X, G2_Y, R_ORDER};
use curve::{Jac, on_curve};
use fq::Fq;
use hash_to_curve::hash_to_curve;
use pairing::{final_exp, miller2};
use tower::Fp2;

// DST for min-sig BLS: "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_".
global DST: [u8; 43] = [
    66, 76, 83, 95, 83, 73, 71, 95, 66, 76, 83, 49, 50, 51, 56, 49, 71, 49, 95, 88, 77, 68, 58,
    83, 72, 65, 45, 50, 53, 54, 95, 83, 83, 87, 85, 95, 82, 79, 95, 78, 85, 76, 95,
];

unconstrained fn fq_at<let N: u32>(b: [u8; N], at: u32) -> (bool, Fq) {
    let mut s = [0; 48];
    for i in 0..48 {
        s[i] = b[at + i];
    }
    Fq::from_bytes(s)
}

// Reads a G1 point and checks that it is on the curve and in the order-r subgroup.
unconstrained fn parse_g1(b: [u8; 96]) -> (bool, Fq, Fq) {
    let (ox, x) = fq_at(b, 0);
    let (oy, y) = fq_at(b, 48);
    let ok = ox & oy & on_curve(x, y, FOUR)
        & Jac::from_affine(x, y).mul_scalar(R_ORDER, 255).is_infinity();
    (ok, x, y)
}

// Reads a G2 point and checks that it is on the curve and in the order-r subgroup.
unconstrained fn parse_g2(b: [u8; 192]) -> (bool, Fp2, Fp2) {
    let (a, x1) = fq_at(b, 0);
    let (c, x0) = fq_at(b, 48);
    let (d, y1) = fq_at(b, 96);
    let (e, y0) = fq_at(b, 144);
    let x = Fp2 { c0: x0, c1: x1 };
    let y = Fp2 { c0: y0, c1: y1 };
    let ok = a & c & d & e & on_curve(x, y, FOUR_XI)
        & Jac::from_affine(x, y).mul_scalar(R_ORDER, 255).is_infinity();
    (ok, x, y)
}

// Verifies a min-sig BLS signature: sig = sk * H(msg) in G1, pk = sk * g2 in G2.
// Checks e(sig, -g2) * e(H(msg), pk) == 1. Returns false for any invalid input.
pub unconstrained fn verify(pk: [u8; 192], sig: [u8; 96], msg: [u8; 32]) -> bool {
    let (ok_sig, sx, sy) = parse_g1(sig);
    let (ok_pk, px, py) = parse_g2(pk);
    if ok_sig & ok_pk {
        let h = hash_to_curve(msg, DST);
        if h.is_infinity() {
            false
        } else {
            let (hx, hy) = h.to_affine();
            final_exp(miller2((sx, sy), (G2_X, -G2_Y), (hx, hy), (px, py))).is_one()
        }
    } else {
        false
    }
}
