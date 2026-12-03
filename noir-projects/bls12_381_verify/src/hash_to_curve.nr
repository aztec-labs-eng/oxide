use crate::consts::{
    ISO_XDEN, ISO_XNUM, ISO_YDEN, ISO_YNUM, SSWU_A, SSWU_B, SSWU_C1, SSWU_C2, SSWU_Z,
};
use crate::curve::Jac;
use crate::fq::{Fld, Fq};

global BUF: u32 = 320;
// h_eff for G1 is 1 - x = 0xd201000000010001.
global H_EFF: [u64; 12] = [0x10001, 0xd2010000, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

// Copies `src` into `buf` at `at`. Returns the new offset.
unconstrained fn put<let N: u32>(buf: &mut [u8; BUF], at: u32, src: [u8; N]) -> u32 {
    for i in 0..N {
        buf[at + i] = src[i];
    }
    at + N
}

// expand_message_xmd with SHA-256 and a 128-byte output (RFC 9380, section 5.3.1).
unconstrained fn expand_message_xmd<let N: u32, let M: u32>(msg: [u8; N], dst: [u8; M]) -> [u8; 128] {
    assert(64 + N + 3 + M + 1 <= BUF);
    let mut buf = [0; BUF];
    let mut n = put(&mut buf, 64, msg);
    buf[n] = 0;
    buf[n + 1] = 128;
    buf[n + 2] = 0;
    n = put(&mut buf, n + 3, dst);
    buf[n] = M as u8;
    let b0 = sha256::sha256_var(buf, (n + 1) as u64);
    let mut out = [0; 128];
    let mut prev = [0; 32];
    for i in 1..5 {
        let mut b = [0; BUF];
        for j in 0..32 {
            b[j] = if i == 1 { b0[j] } else { b0[j] ^ prev[j] };
        }
        b[32] = i as u8;
        let m = put(&mut b, 33, dst);
        b[m] = M as u8;
        prev = sha256::sha256_var(b, (m + 1) as u64);
        for j in 0..32 {
            out[32 * (i - 1) + j] = prev[j];
        }
    }
    out
}

unconstrained fn horner<let N: u32>(c: [Fq; N], x: Fq) -> Fq {
    let mut acc = c[N - 1];
    for k in 1..N {
        acc = acc * x + c[N - 1 - k];
    }
    acc
}

// Simplified SWU map to the curve E' that is 11-isogenous to E (RFC 9380, section 6.6.2).
unconstrained fn map_to_curve_sswu(u: Fq) -> (Fq, Fq) {
    let tv1 = SSWU_Z * u.sqr();
    let tv2 = tv1.sqr() + tv1;
    let x1 = if tv2.is_zero() {
        SSWU_C2
    } else {
        SSWU_C1 * (Fq::one() + tv2.inv())
    };
    let gx1 = x1.sqr() * x1 + SSWU_A * x1 + SSWU_B;
    let y1 = gx1.sqrt();
    let (x, y) = if y1.sqr() == gx1 {
        (x1, y1)
    } else {
        let x2 = tv1 * x1;
        let gx2 = x2.sqr() * x2 + SSWU_A * x2 + SSWU_B;
        (x2, gx2.sqrt())
    };
    (x, if u.sgn0() != y.sgn0() { -y } else { y })
}

// 11-isogeny from E' to E. Returns infinity if a denominator is zero.
unconstrained fn iso_map(x: Fq, y: Fq) -> Jac<Fq> {
    let xd = horner(ISO_XDEN, x);
    let yd = horner(ISO_YDEN, x);
    if xd.is_zero() | yd.is_zero() {
        Jac::infinity()
    } else {
        let i = (xd * yd).inv();
        Jac::from_affine(
            horner(ISO_XNUM, x) * yd * i,
            y * horner(ISO_YNUM, x) * xd * i,
        )
    }
}

// hash_to_curve for G1 (suite BLS12381G1_XMD:SHA-256_SSWU_RO_, RFC 9380).
pub(crate) unconstrained fn hash_to_curve<let N: u32, let M: u32>(msg: [u8; N], dst: [u8; M]) -> Jac<Fq> {
    let e = expand_message_xmd(msg, dst);
    let mut a = [0; 64];
    let mut b = [0; 64];
    for i in 0..64 {
        a[i] = e[i];
        b[i] = e[64 + i];
    }
    let (x0, y0) = map_to_curve_sswu(Fq::from_bytes_reduce(a));
    let (x1, y1) = map_to_curve_sswu(Fq::from_bytes_reduce(b));
    iso_map(x0, y0).add(iso_map(x1, y1)).mul_scalar(H_EFF, 64)
}
