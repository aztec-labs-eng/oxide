use crate::fq::Fld;

// Point in Jacobian coordinates on y^2 = x^3 + b. The point at infinity has z = 0.
pub struct Jac<F> {
    pub x: F,
    pub y: F,
    pub z: F,
}

impl<F> Jac<F>
where
    F: Fld + Eq,
{
    pub fn infinity() -> Self {
        Jac { x: F::one(), y: F::one(), z: F::zero() }
    }

    pub fn from_affine(x: F, y: F) -> Self {
        Jac { x, y, z: F::one() }
    }

    pub fn is_infinity(self) -> bool {
        self.z.is_zero()
    }

    pub fn dbl(self) -> Self {
        let a = self.x.sqr();
        let b = self.y.sqr();
        let c = b.sqr();
        let d = (self.x + b).sqr() - a - c;
        let d = d + d;
        let e = a + a + a;
        let x3 = e.sqr() - d - d;
        let c2 = c + c;
        let c4 = c2 + c2;
        let y3 = e * (d - x3) - c4 - c4;
        let yz = self.y * self.z;
        Jac { x: x3, y: y3, z: yz + yz }
    }

    pub fn add(self, o: Self) -> Self {
        if self.is_infinity() {
            o
        } else if o.is_infinity() {
            self
        } else {
            let z1z1 = self.z.sqr();
            let z2z2 = o.z.sqr();
            let u1 = self.x * z2z2;
            let u2 = o.x * z1z1;
            let s1 = self.y * o.z * z2z2;
            let s2 = o.y * self.z * z1z1;
            let h = u2 - u1;
            let r = s2 - s1;
            if h.is_zero() {
                if r.is_zero() {
                    self.dbl()
                } else {
                    Jac::infinity()
                }
            } else {
                let i = (h + h).sqr();
                let j = h * i;
                let r = r + r;
                let v = u1 * i;
                let x3 = r.sqr() - j - v - v;
                let s1j = s1 * j;
                let y3 = r * (v - x3) - s1j - s1j;
                let z3 = ((self.z + o.z).sqr() - z1z1 - z2z2) * h;
                Jac { x: x3, y: y3, z: z3 }
            }
        }
    }

    // Multiplies by the low `nbits` bits of the little-endian 32-bit limbs `e`.
    pub fn mul_scalar(self, e: [u64; 12], nbits: u32) -> Self {
        let mut acc = Jac::infinity();
        for k in 0..nbits {
            let i = nbits - 1 - k;
            acc = acc.dbl();
            if (e[i / 32] >> ((i % 32) as u64)) & 1 == 1 {
                acc = acc.add(self);
            }
        }
        acc
    }

    pub fn to_affine(self) -> (F, F) {
        let zi = self.z.inv();
        let zi2 = zi.sqr();
        (self.x * zi2, self.y * zi2 * zi)
    }
}

// Checks y^2 = x^3 + b.
pub fn on_curve<F>(x: F, y: F, b: F) -> bool
where
    F: Fld + Eq,
{
    y.sqr() == x.sqr() * x + b
}
