use crate::consts::{NPRIME, P, PM2, PP1D4, R2, TWO256};
use std::ops::{Add, Mul, Neg, Sub};

// Field operations that the curve code needs.
pub trait Fld: Add + Sub + Mul + Neg {
    fn zero() -> Self;
    fn one() -> Self;
    fn sqr(self) -> Self;
    fn is_zero(self) -> bool;
    fn inv(self) -> Self;
}

global MASK: u64 = 0xffffffff;

// Element of Fq in Montgomery form (R = 2^384). Twelve 32-bit limbs, little endian.
pub struct Fq {
    pub l: [u64; 12],
}

fn geq_p(a: [u64; 12]) -> bool {
    let mut res = true;
    let mut done = false;
    for k in 0..12 {
        let i = 11 - k;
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

fn sub_p(a: [u64; 12]) -> [u64; 12] {
    let mut r = [0; 12];
    let mut borrow = 0;
    for i in 0..12 {
        let d = a[i] + 0x100000000 - P[i] - borrow;
        r[i] = d & MASK;
        borrow = 1 - (d >> 32);
    }
    r
}

impl Fq {
    // Reads canonical big-endian bytes. The flag is false if the value is not below p.
    pub fn from_bytes(b: [u8; 48]) -> (bool, Fq) {
        let mut l = [0; 12];
        for i in 0..12 {
            let o = 44 - 4 * i;
            l[i] = ((b[o] as u64) << 24)
                | ((b[o + 1] as u64) << 16)
                | ((b[o + 2] as u64) << 8)
                | (b[o + 3] as u64);
        }
        (!geq_p(l), Fq { l } * Fq { l: R2 })
    }

    // Reads 64 big-endian bytes and reduces them mod p.
    pub fn from_bytes_reduce(b: [u8; 64]) -> Fq {
        let mut hi = [0; 12];
        let mut lo = [0; 12];
        for i in 0..8 {
            let o = 28 - 4 * i;
            for j in 0..4 {
                hi[i] = (hi[i] << 8) | (b[o + j] as u64);
                lo[i] = (lo[i] << 8) | (b[32 + o + j] as u64);
            }
        }
        let r2 = Fq { l: R2 };
        (Fq { l: hi } * r2) * TWO256 + Fq { l: lo } * r2
    }

    // Parity of the canonical value.
    pub fn sgn0(self) -> u64 {
        let mut one = [0; 12];
        one[0] = 1;
        (self * Fq { l: one }).l[0] & 1
    }

    pub fn pow(self, e: [u64; 12]) -> Fq {
        let mut r = Fq::one();
        for k in 0..384 {
            let i = 383 - k;
            r = r.sqr();
            if (e[i / 32] >> ((i % 32) as u64)) & 1 == 1 {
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

impl Add for Fq {
    fn add(self, o: Self) -> Self {
        let mut r = [0; 12];
        let mut c = 0;
        for i in 0..12 {
            let s = self.l[i] + o.l[i] + c;
            r[i] = s & MASK;
            c = s >> 32;
        }
        if geq_p(r) {
            r = sub_p(r);
        }
        Fq { l: r }
    }
}

impl Sub for Fq {
    fn sub(self, o: Self) -> Self {
        let mut r = [0; 12];
        let mut borrow = 0;
        for i in 0..12 {
            let d = self.l[i] + 0x100000000 - o.l[i] - borrow;
            r[i] = d & MASK;
            borrow = 1 - (d >> 32);
        }
        if borrow == 1 {
            let mut c = 0;
            for i in 0..12 {
                let s = r[i] + P[i] + c;
                r[i] = s & MASK;
                c = s >> 32;
            }
        }
        Fq { l: r }
    }
}

impl Neg for Fq {
    fn neg(self) -> Self {
        Fq::zero() - self
    }
}

// Montgomery product (CIOS).
impl Mul for Fq {
    fn mul(self, o: Self) -> Self {
        let mut t = [0 as u64; 14];
        for i in 0..12 {
            let bi = o.l[i];
            let mut c = 0;
            for j in 0..12 {
                let s = t[j] + self.l[j] * bi + c;
                t[j] = s & MASK;
                c = s >> 32;
            }
            let s = t[12] + c;
            t[12] = s & MASK;
            t[13] = s >> 32;
            let m = (t[0] * NPRIME) & MASK;
            let mut c = (t[0] + m * P[0]) >> 32;
            for j in 1..12 {
                let s = t[j] + m * P[j] + c;
                t[j - 1] = s & MASK;
                c = s >> 32;
            }
            let s = t[12] + c;
            t[11] = s & MASK;
            t[12] = t[13] + (s >> 32);
        }
        let mut r = [0; 12];
        for i in 0..12 {
            r[i] = t[i];
        }
        if geq_p(r) {
            r = sub_p(r);
        }
        Fq { l: r }
    }
}

impl Fld for Fq {
    fn zero() -> Self {
        Fq { l: [0; 12] }
    }
    // R mod p.
    fn one() -> Self {
        Fq { l: crate::consts::ONE }
    }
    fn sqr(self) -> Self {
        self * self
    }
    fn is_zero(self) -> bool {
        self.l == [0; 12]
    }
    fn inv(self) -> Self {
        self.pow(PM2)
    }
}
