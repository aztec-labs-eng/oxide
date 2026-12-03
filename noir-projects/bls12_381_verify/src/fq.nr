use crate::consts::{NPRIME, ONE, P, PM2, PP1D4, R2, TWO256};
use std::ops::{Add, Mul, Neg, Sub};

// Field operations that the curve code needs.
pub trait Fld: Add + Sub + Mul + Neg {
    fn zero() -> Self;
    fn one() -> Self;
    fn sqr(self) -> Self;
    fn is_zero(self) -> bool;
    fn inv(self) -> Self;
}

global MASK: u128 = 0xffffffffffffffff;
global TWO64: u128 = 0x10000000000000000;

// Element of Fq in Montgomery form (R = 2^384). Six 64-bit limbs, little endian.
pub struct Fq {
    pub l: [u64; 6],
}

fn geq_p(a: [u64; 6]) -> bool {
    let mut res = true;
    let mut done = false;
    for k in 0..6 {
        let i = 5 - k;
        if !done {
            if a[i] > P[i] {
                done = true;
            } else if a[i] < P[i] {
                res = false;
                done = true;
            }
        }
    }
    res
}

fn sub_p(a: [u64; 6]) -> [u64; 6] {
    let mut r = [0; 6];
    let mut borrow = 0;
    for i in 0..6 {
        let d = (a[i] as u128) + TWO64 - (P[i] as u128) - borrow;
        r[i] = (d & MASK) as u64;
        borrow = 1 - (d >> 64);
    }
    r
}

fn be_limb<let N: u32>(b: [u8; N], at: u32) -> u64 {
    let mut x = 0;
    for j in 0..8 {
        x = (x << 8) | (b[at + j] as u64);
    }
    x
}

impl Fq {
    // Reads canonical big-endian bytes. The flag is false if the value is not below p.
    pub fn from_bytes(b: [u8; 48]) -> (bool, Fq) {
        let mut l = [0; 6];
        for i in 0..6 {
            l[i] = be_limb(b, 40 - 8 * i);
        }
        (!geq_p(l), Fq { l } * Fq { l: R2 })
    }

    // Reads 64 big-endian bytes and reduces them mod p.
    pub fn from_bytes_reduce(b: [u8; 64]) -> Fq {
        let mut hi = [0; 6];
        let mut lo = [0; 6];
        for i in 0..4 {
            hi[i] = be_limb(b, 24 - 8 * i);
            lo[i] = be_limb(b, 56 - 8 * i);
        }
        let r2 = Fq { l: R2 };
        (Fq { l: hi } * r2) * TWO256 + Fq { l: lo } * r2
    }

    // Parity of the canonical value.
    pub fn sgn0(self) -> u64 {
        let mut one = [0; 6];
        one[0] = 1;
        (self * Fq { l: one }).l[0] & 1
    }

    pub fn pow(self, e: [u64; 6]) -> Fq {
        let mut r = Fq::one();
        for k in 0..384 {
            let i = 383 - k;
            r = r.sqr();
            if (e[i / 64] >> ((i % 64) as u64)) & 1 == 1 {
                r = r * self;
            }
        }
        r
    }

    pub fn sqrt(self) -> Fq {
        self.pow(PP1D4)
    }
}

impl Eq for Fq {
    fn eq(self, o: Self) -> bool {
        self.l == o.l
    }
}

// The three field operations below are separate Brillig functions. This keeps the compiler
// from inlining their loops into every caller.
impl Add for Fq {
    fn add(self, o: Self) -> Self {
        // Safety: this crate runs only in Brillig and has no circuit constraints.
        unsafe {
            fq_add(self, o)
        }
    }
}

impl Sub for Fq {
    fn sub(self, o: Self) -> Self {
        // Safety: this crate runs only in Brillig and has no circuit constraints.
        unsafe {
            fq_sub(self, o)
        }
    }
}

impl Mul for Fq {
    fn mul(self, o: Self) -> Self {
        // Safety: this crate runs only in Brillig and has no circuit constraints.
        unsafe {
            fq_mul(self, o)
        }
    }
}

impl Neg for Fq {
    fn neg(self) -> Self {
        Fq::zero() - self
    }
}

#[inline_never]
unconstrained fn fq_add(a: Fq, b: Fq) -> Fq {
    let mut r = [0; 6];
    let mut c = 0;
    for i in 0..6 {
        let s = (a.l[i] as u128) + (b.l[i] as u128) + c;
        r[i] = (s & MASK) as u64;
        c = s >> 64;
    }
    if geq_p(r) {
        r = sub_p(r);
    }
    Fq { l: r }
}

#[inline_never]
unconstrained fn fq_sub(a: Fq, b: Fq) -> Fq {
    let mut r = [0; 6];
    let mut borrow = 0;
    for i in 0..6 {
        let d = (a.l[i] as u128) + TWO64 - (b.l[i] as u128) - borrow;
        r[i] = (d & MASK) as u64;
        borrow = 1 - (d >> 64);
    }
    if borrow == 1 {
        let mut c = 0;
        for i in 0..6 {
            let s = (r[i] as u128) + (P[i] as u128) + c;
            r[i] = (s & MASK) as u64;
            c = s >> 64;
        }
    }
    Fq { l: r }
}

// Montgomery product (CIOS).
#[inline_never]
unconstrained fn fq_mul(a: Fq, b: Fq) -> Fq {
    let mut t = [0 as u128; 8];
    for i in 0..6 {
        let bi = b.l[i] as u128;
        let mut c = 0;
        for j in 0..6 {
            let s = t[j] + (a.l[j] as u128) * bi + c;
            t[j] = s & MASK;
            c = s >> 64;
        }
        let s = t[6] + c;
        t[6] = s & MASK;
        t[7] = s >> 64;
        let m = (t[0] * (NPRIME as u128)) & MASK;
        let mut c = (t[0] + m * (P[0] as u128)) >> 64;
        for j in 1..6 {
            let s = t[j] + m * (P[j] as u128) + c;
            t[j - 1] = s & MASK;
            c = s >> 64;
        }
        let s = t[6] + c;
        t[5] = s & MASK;
        t[6] = t[7] + (s >> 64);
    }
    let mut r = [0; 6];
    for i in 0..6 {
        r[i] = t[i] as u64;
    }
    if geq_p(r) {
        r = sub_p(r);
    }
    Fq { l: r }
}

impl Fld for Fq {
    fn zero() -> Self {
        Fq { l: [0; 6] }
    }
    // R mod p.
    fn one() -> Self {
        Fq { l: ONE }
    }
    fn sqr(self) -> Self {
        self * self
    }
    fn is_zero(self) -> bool {
        self.l == [0; 6]
    }
    fn inv(self) -> Self {
        self.pow(PM2)
    }
}
