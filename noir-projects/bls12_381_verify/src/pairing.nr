use crate::fq::{Fld, Fq};
use crate::tower::{Fp12, Fp2, Fp6};

// |x| for BLS12-381. The parameter x is negative.
global BLS_X: u64 = 0xd201000000010000;

// G2 point in Jacobian coordinates, as in the Miller loop steps of eprint 2010/354.
struct G2J {
    x: Fp2,
    y: Fp2,
    z: Fp2,
}

type Line = (Fp2, Fp2, Fp2);

fn dbl_step(r: G2J) -> (G2J, Line) {
    let t0 = r.x.sqr();
    let t1 = r.y.sqr();
    let t2 = t1.sqr();
    let t3 = (t1 + r.x).sqr() - t0 - t2;
    let t3 = t3 + t3;
    let t4 = t0 + t0 + t0;
    let t6 = r.x + t4;
    let t5 = t4.sqr();
    let zz = r.z.sqr();
    let x = t5 - t3 - t3;
    let z = (r.z + r.y).sqr() - t1 - zz;
    let t2 = t2 + t2;
    let t2 = t2 + t2;
    let t2 = t2 + t2;
    let y = (t3 - x) * t4 - t2;
    let t3 = t4 * zz;
    let t3 = -(t3 + t3);
    let t6 = t6.sqr() - t0 - t5;
    let t1 = t1 + t1;
    let t1 = t1 + t1;
    let t6 = t6 - t1;
    let t0 = z * zz;
    (G2J { x, y, z }, (t0 + t0, t3, t6))
}

fn add_step(r: G2J, qx: Fp2, qy: Fp2) -> (G2J, Line) {
    let zz = r.z.sqr();
    let yy = qy.sqr();
    let t0 = zz * qx;
    let t1 = ((qy + r.z).sqr() - yy - zz) * zz;
    let t2 = t0 - r.x;
    let t3 = t2.sqr();
    let t4 = t3 + t3;
    let t4 = t4 + t4;
    let t5 = t4 * t2;
    let t6 = t1 - r.y - r.y;
    let t9 = t6 * qx;
    let t7 = t4 * r.x;
    let x = t6.sqr() - t5 - t7 - t7;
    let z = (r.z + t2).sqr() - zz - t3;
    let t10 = qy + z;
    let t8 = (t7 - x) * t6;
    let t0 = r.y * t5;
    let t0 = t0 + t0;
    let y = t8 - t0;
    let t10 = t10.sqr() - yy - z.sqr();
    let t9 = t9 + t9 - t10;
    let t6 = -t6;
    (G2J { x, y, z }, (z + z, t6 + t6, t9))
}

// Multiplies f by the line value at the G1 point (px, py).
fn mul_line(f: Fp12, l: Line, px: Fq, py: Fq) -> Fp12 {
    let (a, b, c) = l;
    let z = Fp2::zero();
    let sparse = Fp12 {
        c0: Fp6 { c0: c, c1: b.scale(px), c2: z },
        c1: Fp6 { c0: z, c1: a.scale(py), c2: z },
    };
    f * sparse
}

// Product of the Miller loops of (p1, q1) and (p2, q2) with Q in affine coordinates.
pub fn miller2(p1: (Fq, Fq), q1: (Fp2, Fp2), p2: (Fq, Fq), q2: (Fp2, Fp2)) -> Fp12 {
    let mut f = Fp12::one();
    let mut r1 = G2J { x: q1.0, y: q1.1, z: Fp2::one() };
    let mut r2 = G2J { x: q2.0, y: q2.1, z: Fp2::one() };
    for k in 0..62 {
        let i = 62 - k;
        let (n1, l1) = dbl_step(r1);
        let (n2, l2) = dbl_step(r2);
        r1 = n1;
        r2 = n2;
        f = mul_line(f, l1, p1.0, p1.1);
        f = mul_line(f, l2, p2.0, p2.1);
        if (BLS_X >> (i as u64)) & 1 == 1 {
            let (n1, l1) = add_step(r1, q1.0, q1.1);
            let (n2, l2) = add_step(r2, q2.0, q2.1);
            r1 = n1;
            r2 = n2;
            f = mul_line(f, l1, p1.0, p1.1);
            f = mul_line(f, l2, p2.0, p2.1);
        }
        f = f.sqr();
    }
    let (_, l1) = dbl_step(r1);
    let (_, l2) = dbl_step(r2);
    f = mul_line(f, l1, p1.0, p1.1);
    f = mul_line(f, l2, p2.0, p2.1);
    f.conj()
}

// f^|x| then conjugate, because x is negative. f is in the cyclotomic subgroup.
fn exp_x(f: Fp12) -> Fp12 {
    let mut r = Fp12::one();
    for k in 0..64 {
        let i = 63 - k;
        r = r.sqr();
        if (BLS_X >> (i as u64)) & 1 == 1 {
            r = r * f;
        }
    }
    r.conj()
}

// f^((p^12 - 1) / r), up to a fixed cube that does not change a check against 1.
pub fn final_exp(f: Fp12) -> Fp12 {
    let t2 = f.conj() * f.inv();
    let t2 = t2.frob().frob() * t2;
    let t1 = t2.sqr().conj();
    let mut t3 = exp_x(t2);
    let t4 = t3.sqr();
    let t5 = t1 * t3;
    let t1 = exp_x(t5);
    let t0 = exp_x(t1);
    let t6 = exp_x(t0) * t4;
    let t4 = exp_x(t6);
    let t4 = t4 * (t5.conj() * t2);
    let t1 = (t1 * t2).frob().frob().frob();
    let t6 = (t6 * t2.conj()).frob();
    t3 = (t3 * t0).frob().frob();
    t3 * t1 * t6 * t4
}
