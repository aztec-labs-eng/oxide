//! Unconstrained ECDSA P-384 (secp384r1) verification with SHA-384, as in FIPS 186-5.
//!
//! The functions run only in Brillig. They prove nothing in a circuit. The token contract calls them from its
//! unconstrained note validation, so a check costs PXE time and no gates.
//!
//! The functions return `false` for any input that is not a valid signature: a coordinate or a scalar out of range, a
//! public key that is not on the curve, or a wrong signature. They do not panic on such inputs.

use bignum::{BigNum, Secp384r1_Fq, Secp384r1_Fr};
use noir_bigcurve::{BigCurve, Secp384r1};
use sha512::sha384;

mod tests;
mod vectors;

/// An affine P-384 public key, each coordinate 48 bytes big-endian.
pub struct PublicKey {
    pub x: [u8; 48],
    pub y: [u8; 48],
}

/// An ECDSA signature `(r, s)`, each scalar 48 bytes big-endian.
pub struct Signature {
    pub r: [u8; 48],
    pub s: [u8; 48],
}

/// Verify `signature` over `SHA-384(message)` under `public_key`.
pub unconstrained fn verify<let N: u32>(public_key: PublicKey, signature: Signature, message: [u8; N]) -> bool {
    verify_digest(public_key, signature, sha384::digest(message))
}

/// Verify `signature` over a 48-byte SHA-384 `digest` under `public_key`.
pub unconstrained fn verify_digest(public_key: PublicKey, signature: Signature, digest: [u8; 48]) -> bool {
    let p = Secp384r1_Fq::modulus().to_be_bytes();
    let n = Secp384r1_Fr::modulus().to_be_bytes();

    if !(lt(public_key.x, p) & lt(public_key.y, p) & is_scalar(signature.r, n) & is_scalar(signature.s, n)) {
        false
    } else {
        let x = Secp384r1_Fq::from_be_bytes(public_key.x);
        let y = Secp384r1_Fq::from_be_bytes(public_key.y);
        if !is_on_curve(x, y) {
            false
        } else {
            let r = Secp384r1_Fr::from_be_bytes(signature.r);
            let s = Secp384r1_Fr::from_be_bytes(signature.s);
            // The digest is as wide as the group order, so `e = digest mod n` needs no truncation.
            let e = reduce(digest, n);

            let w = s.__invmod();
            let u1 = e.__mul(w);
            let u2 = r.__mul(w);

            // R = u1 * G + u2 * Q.
            let g = Secp384r1::one();
            let rx = double_scalar_mul(u1.to_be_bytes(), g.x, g.y, u2.to_be_bytes(), x, y);
            // `x(R) mod n == r`. `x(R) < p < 2n`, so one conditional subtraction reduces it.
            rx.is_some() & reduce(rx.unwrap_unchecked().to_be_bytes(), n).__eq(r)
        }
    }
}

/// A Jacobian point `(X, Y, Z)` with affine `(X / Z^2, Y / Z^3)`. `infinity` marks the identity.
struct Jacobian {
    x: Secp384r1_Fq,
    y: Secp384r1_Fq,
    z: Secp384r1_Fq,
    infinity: bool,
}

/// An affine point. `infinity` marks the identity.
struct Affine {
    x: Secp384r1_Fq,
    y: Secp384r1_Fq,
    infinity: bool,
}

/// The affine x of `a * P + b * Q` by Shamir's trick, or none for the identity.
unconstrained fn double_scalar_mul(
    a: [u8; 48],
    px: Secp384r1_Fq,
    py: Secp384r1_Fq,
    b: [u8; 48],
    qx: Secp384r1_Fq,
    qy: Secp384r1_Fq,
) -> Option<Secp384r1_Fq> {
    let p = Affine { x: px, y: py, infinity: false };
    let q = Affine { x: qx, y: qy, infinity: false };
    let pq = to_affine(
        add_mixed(
            Jacobian { x: px, y: py, z: Secp384r1_Fq::one(), infinity: false },
            q,
        ),
    );
    let mut acc =
        Jacobian { x: Secp384r1_Fq::zero(), y: Secp384r1_Fq::zero(), z: Secp384r1_Fq::zero(), infinity: true };
    for i in 0..384 {
        acc = double(acc);
        let byte = i / 8;
        let shift = (7 - (i % 8)) as u8;
        let bit_a = (a[byte] >> shift) & 1;
        let bit_b = (b[byte] >> shift) & 1;
        if (bit_a == 1) & (bit_b == 1) {
            acc = add_mixed(acc, pq);
        } else if bit_a == 1 {
            acc = add_mixed(acc, p);
        } else if bit_b == 1 {
            acc = add_mixed(acc, q);
        }
    }
    let r = to_affine(acc);
    if r.infinity {
        Option::none()
    } else {
        Option::some(r.x)
    }
}

/// Doubling for `a = -3` (dbl-2001-b).
unconstrained fn double(p: Jacobian) -> Jacobian {
    if p.infinity | p.y.__is_zero() {
        Jacobian { x: p.x, y: p.y, z: p.z, infinity: true }
    } else {
        let delta = p.z.__sqr();
        let gamma = p.y.__sqr();
        let beta = p.x.__mul(gamma);
        let t = p.x.__sub(delta).__mul(p.x.__add(delta));
        let alpha = t.__add(t).__add(t);
        let beta4 = beta.__add(beta).__add(beta).__add(beta);
        let x3 = alpha.__sqr().__sub(beta4.__add(beta4));
        let z3 = p.y.__add(p.z).__sqr().__sub(gamma).__sub(delta);
        let gamma2 = gamma.__sqr();
        let gamma8 = gamma2.__add(gamma2).__add(gamma2).__add(gamma2);
        let y3 = alpha.__mul(beta4.__sub(x3)).__sub(gamma8.__add(gamma8));
        Jacobian { x: x3, y: y3, z: z3, infinity: false }
    }
}

/// `p + q` for Jacobian `p` and affine `q` (madd-2007-bl), with the identity and doubling cases.
unconstrained fn add_mixed(p: Jacobian, q: Affine) -> Jacobian {
    if q.infinity {
        p
    } else if p.infinity {
        Jacobian { x: q.x, y: q.y, z: Secp384r1_Fq::one(), infinity: false }
    } else {
        let z1z1 = p.z.__sqr();
        let u2 = q.x.__mul(z1z1);
        let s2 = q.y.__mul(p.z).__mul(z1z1);
        let h = u2.__sub(p.x);
        let s = s2.__sub(p.y);
        if h.__is_zero() {
            if s.__is_zero() {
                double(p)
            } else {
                Jacobian { x: p.x, y: p.y, z: p.z, infinity: true }
            }
        } else {
            let hh = h.__sqr();
            let i = hh.__add(hh).__add(hh).__add(hh);
            let j = h.__mul(i);
            let rr = s.__add(s);
            let v = p.x.__mul(i);
            let x3 = rr.__sqr().__sub(j).__sub(v.__add(v));
            let y1j = p.y.__mul(j);
            let y3 = rr.__mul(v.__sub(x3)).__sub(y1j.__add(y1j));
            let z3 = p.z.__add(h).__sqr().__sub(z1z1).__sub(hh);
            Jacobian { x: x3, y: y3, z: z3, infinity: false }
        }
    }
}

unconstrained fn to_affine(p: Jacobian) -> Affine {
    if p.infinity {
        Affine { x: Secp384r1_Fq::zero(), y: Secp384r1_Fq::zero(), infinity: true }
    } else {
        let zinv = p.z.__invmod();
        let zinv2 = zinv.__sqr();
        Affine { x: p.x.__mul(zinv2), y: p.y.__mul(zinv2).__mul(zinv), infinity: false }
    }
}

unconstrained fn is_on_curve(x: Secp384r1_Fq, y: Secp384r1_Fq) -> bool {
    let lhs = y.__sqr();
    let rhs = x.__sqr().__mul(x).__add(Secp384r1::a().__mul(x)).__add(Secp384r1::b());
    lhs.__eq(rhs)
}

/// `0 < value < n`.
unconstrained fn is_scalar(value: [u8; 48], n: [u8; 48]) -> bool {
    lt([0; 48], value) & lt(value, n)
}

/// `value mod n` for `value < 2n`.
unconstrained fn reduce(value: [u8; 48], n: [u8; 48]) -> Secp384r1_Fr {
    if lt(value, n) {
        Secp384r1_Fr::from_be_bytes(value)
    } else {
        Secp384r1_Fr::from_be_bytes(sub(value, n))
    }
}

/// Big-endian `a < b`.
unconstrained fn lt(a: [u8; 48], b: [u8; 48]) -> bool {
    let mut result = false;
    let mut decided = false;
    for i in 0..48 {
        if !decided & (a[i] != b[i]) {
            result = a[i] < b[i];
            decided = true;
        }
    }
    result
}

/// Big-endian `a - b` for `a >= b`.
unconstrained fn sub(a: [u8; 48], b: [u8; 48]) -> [u8; 48] {
    let mut out = [0; 48];
    let mut borrow: u16 = 0;
    for j in 0..48 {
        let i = 47 - j;
        let diff = (a[i] as u16) + 256 - (b[i] as u16) - borrow;
        out[i] = (diff & 0xff) as u8;
        borrow = 1 - (diff >> 8);
    }
    out
}
