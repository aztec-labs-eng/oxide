use crate::consts::{FROB12_1, FROB6_1, FROB6_2};
use crate::fq::{Fld, Fq};
use std::ops::{Add, Mul, Neg, Sub};

// Fq2 = Fq[u] / (u^2 + 1).
pub struct Fp2 {
    pub c0: Fq,
    pub c1: Fq,
}

// Fq6 = Fq2[v] / (v^3 - (1 + u)).
pub struct Fp6 {
    pub c0: Fp2,
    pub c1: Fp2,
    pub c2: Fp2,
}

// Fq12 = Fq6[w] / (w^2 - v).
pub struct Fp12 {
    pub c0: Fp6,
    pub c1: Fp6,
}

impl Fp2 {
    // Multiply by 1 + u.
    pub fn mul_xi(self) -> Fp2 {
        Fp2 { c0: self.c0 - self.c1, c1: self.c0 + self.c1 }
    }
    pub fn conj(self) -> Fp2 {
        Fp2 { c0: self.c0, c1: -self.c1 }
    }
    pub fn scale(self, k: Fq) -> Fp2 {
        Fp2 { c0: self.c0 * k, c1: self.c1 * k }
    }
    pub fn double(self) -> Fp2 {
        self + self
    }
}

impl Eq for Fp2 {
    fn eq(self, o: Self) -> bool {
        (self.c0 == o.c0) & (self.c1 == o.c1)
    }
}

impl Add for Fp2 {
    fn add(self, o: Self) -> Self {
        Fp2 { c0: self.c0 + o.c0, c1: self.c1 + o.c1 }
    }
}

impl Sub for Fp2 {
    fn sub(self, o: Self) -> Self {
        Fp2 { c0: self.c0 - o.c0, c1: self.c1 - o.c1 }
    }
}

impl Neg for Fp2 {
    fn neg(self) -> Self {
        Fp2 { c0: -self.c0, c1: -self.c1 }
    }
}

impl Mul for Fp2 {
    fn mul(self, o: Self) -> Self {
        let v0 = self.c0 * o.c0;
        let v1 = self.c1 * o.c1;
        Fp2 { c0: v0 - v1, c1: (self.c0 + self.c1) * (o.c0 + o.c1) - v0 - v1 }
    }
}

impl Fld for Fp2 {
    fn zero() -> Self {
        Fp2 { c0: Fq::zero(), c1: Fq::zero() }
    }
    fn one() -> Self {
        Fp2 { c0: Fq::one(), c1: Fq::zero() }
    }
    fn sqr(self) -> Self {
        let t = self.c0 * self.c1;
        Fp2 { c0: (self.c0 + self.c1) * (self.c0 - self.c1), c1: t + t }
    }
    fn is_zero(self) -> bool {
        self.c0.is_zero() & self.c1.is_zero()
    }
    fn inv(self) -> Self {
        let t = (self.c0.sqr() + self.c1.sqr()).inv();
        Fp2 { c0: self.c0 * t, c1: -(self.c1 * t) }
    }
}

impl Fp6 {
    // Multiply by v.
    pub fn mul_v(self) -> Fp6 {
        Fp6 { c0: self.c2.mul_xi(), c1: self.c0, c2: self.c1 }
    }
    pub fn scale(self, k: Fp2) -> Fp6 {
        Fp6 { c0: self.c0 * k, c1: self.c1 * k, c2: self.c2 * k }
    }
    pub fn frob(self) -> Fp6 {
        Fp6 { c0: self.c0.conj(), c1: self.c1.conj() * FROB6_1, c2: self.c2.conj() * FROB6_2 }
    }
}

impl Add for Fp6 {
    fn add(self, o: Self) -> Self {
        Fp6 { c0: self.c0 + o.c0, c1: self.c1 + o.c1, c2: self.c2 + o.c2 }
    }
}

impl Sub for Fp6 {
    fn sub(self, o: Self) -> Self {
        Fp6 { c0: self.c0 - o.c0, c1: self.c1 - o.c1, c2: self.c2 - o.c2 }
    }
}

impl Neg for Fp6 {
    fn neg(self) -> Self {
        Fp6 { c0: -self.c0, c1: -self.c1, c2: -self.c2 }
    }
}

impl Mul for Fp6 {
    fn mul(self, o: Self) -> Self {
        let aa = self.c0 * o.c0;
        let bb = self.c1 * o.c1;
        let cc = self.c2 * o.c2;
        Fp6 {
            c0: ((self.c1 + self.c2) * (o.c1 + o.c2) - bb - cc).mul_xi() + aa,
            c1: (self.c0 + self.c1) * (o.c0 + o.c1) - aa - bb + cc.mul_xi(),
            c2: (self.c0 + self.c2) * (o.c0 + o.c2) - aa - cc + bb,
        }
    }
}

impl Fp6 {
    pub fn inv(self) -> Fp6 {
        let a = self.c0.sqr() - (self.c1 * self.c2).mul_xi();
        let b = self.c2.sqr().mul_xi() - self.c0 * self.c1;
        let c = self.c1.sqr() - self.c0 * self.c2;
        let t = ((self.c1 * c + self.c2 * b).mul_xi() + self.c0 * a).inv();
        Fp6 { c0: a * t, c1: b * t, c2: c * t }
    }
}

impl Fp12 {
    pub fn one() -> Fp12 {
        let z = Fp2::zero();
        Fp12 { c0: Fp6 { c0: Fp2::one(), c1: z, c2: z }, c1: Fp6 { c0: z, c1: z, c2: z } }
    }
    pub fn conj(self) -> Fp12 {
        Fp12 { c0: self.c0, c1: -self.c1 }
    }
    pub fn sqr(self) -> Fp12 {
        let ab = self.c0 * self.c1;
        Fp12 {
            c0: (self.c1.mul_v() + self.c0) * (self.c0 + self.c1) - ab - ab.mul_v(),
            c1: ab + ab,
        }
    }
    pub fn inv(self) -> Fp12 {
        let t = (self.c0 * self.c0 - (self.c1 * self.c1).mul_v()).inv();
        Fp12 { c0: self.c0 * t, c1: -(self.c1 * t) }
    }
    // The p-power Frobenius map.
    pub fn frob(self) -> Fp12 {
        Fp12 { c0: self.c0.frob(), c1: self.c1.frob().scale(FROB12_1) }
    }
    pub fn is_one(self) -> bool {
        let one = Fp12::one();
        (self.c0.c0 == one.c0.c0)
            & self.c0.c1.is_zero()
            & self.c0.c2.is_zero()
            & self.c1.c0.is_zero()
            & self.c1.c1.is_zero()
            & self.c1.c2.is_zero()
    }
}

impl Add for Fp12 {
    fn add(self, o: Self) -> Self {
        Fp12 { c0: self.c0 + o.c0, c1: self.c1 + o.c1 }
    }
}

impl Mul for Fp12 {
    fn mul(self, o: Self) -> Self {
        let aa = self.c0 * o.c0;
        let bb = self.c1 * o.c1;
        Fp12 { c0: bb.mul_v() + aa, c1: (self.c0 + self.c1) * (o.c0 + o.c1) - aa - bb }
    }
}
