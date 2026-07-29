//! Multiplication of secp256k1's generator by a witness scalar.
//!
//! `BigCurve::mul` spends most of its constraints on the 256 doublings of a double-and-add ladder,
//! which exist only because the base point is a witness. Multiplying a compile-time base needs
//! none of them: writing the scalar in base 16 gives
//!
//! $$ G \cdot s = \sum_{i} (d_i \cdot 16^i) \cdot G, \qquad d_i \in [0, 16) $$
//!
//! and every term is a table entry, so a window costs one lookup and one addition.
//!
//! Each row carries a distinct offset so that no entry is the point at infinity and the accumulator
//! keeps landing on a point unrelated to its next addend, which is what lets the additions use the
//! incomplete formulae. The offsets cancel, so the accumulated windows need no correction.

use bigcurve::curves::secp256k1::Secp256k1;
use bigcurve::internal::evaluate_quadratic_expression;
use bignum::{BigNum, Secp256k1_Fq};

use crate::comb_table::{COMB_WINDOWS, COMB_X, COMB_Y};

unconstrained fn add_hint(
    x1: Secp256k1_Fq,
    y1: Secp256k1_Fq,
    x2: Secp256k1_Fq,
    y2: Secp256k1_Fq,
) -> (Secp256k1_Fq, Secp256k1_Fq, Secp256k1_Fq) {
    let lambda = (y2 - y1) / (x2 - x1);
    let x3 = lambda * lambda - x2 - x1;
    (lambda, x3, lambda * (x1 - x3) - y1)
}

/// Affine addition via the incomplete chord formulae, the same three constraints noir_bigcurve's
/// MSM inner loop uses. `p.x != q.x` is asserted rather than handled: a collision makes the circuit
/// unsatisfiable, never unsound, and the offset generators put it out of reach.
pub fn incomplete_add(p: Secp256k1, q: Secp256k1) -> Secp256k1 {
    let (x1, y1, x2, y2) = (p.x, p.y, q.x, q.y);
    // Safety: the three constraints below pin (lambda, x3, y3) to the chord-addition result.
    let (lambda, x3, y3) = unsafe { add_hint(x1, y1, x2, y2) };
    x3.validate_in_range();
    y3.validate_in_range();
    lambda.validate_in_range();
    x1.assert_is_not_equal(x2);

    // lambda * (x2 - x1) - (y2 - y1) = 0
    evaluate_quadratic_expression(
        [[lambda]],
        [[false]],
        [[x2, x1]],
        [[false, true]],
        [y2, y1],
        [true, false],
    );
    // lambda^2 - x3 - x2 - x1 = 0
    evaluate_quadratic_expression(
        [[lambda]],
        [[false]],
        [[lambda]],
        [[false]],
        [x3, x2, x1],
        [true, true, true],
    );
    // lambda * (x3 - x1) + y3 + y1 = 0
    evaluate_quadratic_expression(
        [[lambda]],
        [[false]],
        [[x3, x1]],
        [[false, true]],
        [y3, y1],
        [false, false],
    );

    Secp256k1 { x: x3, y: y3, is_infinity: false }
}

/// Little-endian base-16 digits of a big-endian value, zero-padded to a full set of windows.
///
/// The caller supplies bytes from a constrained decomposition, which is what binds the digits to
/// the scalar being multiplied.
pub fn nibbles_be<let N: u32>(bytes: [u8; N]) -> [u8; COMB_WINDOWS] {
    let mut digits: [u8; COMB_WINDOWS] = [0; COMB_WINDOWS];
    for i in 0..N {
        let byte = bytes[N - 1 - i];
        digits[2 * i] = byte & 15;
        digits[2 * i + 1] = byte >> 4;
    }
    digits
}

/// `G * sum_i(digits[i] * 16^i)`.
///
/// Digits come from `nibbles_be`, so they are already four bits wide and already bound to the
/// scalar. A zero scalar has no affine representation and makes the circuit unsatisfiable.
pub fn fixed_base_mul(digits: [u8; COMB_WINDOWS]) -> Secp256k1 {
    let mut acc = Secp256k1 {
        x: COMB_X[0][digits[0] as u32],
        y: COMB_Y[0][digits[0] as u32],
        is_infinity: false,
    };
    for i in 1..COMB_WINDOWS {
        let digit = digits[i] as u32;
        let entry = Secp256k1 { x: COMB_X[i][digit], y: COMB_Y[i][digit], is_infinity: false };
        acc = incomplete_add(acc, entry);
    }
    acc
}

mod test {
    use crate::comb_table::{COMB_ENTRIES, COMB_WINDOW_BITS, COMB_WINDOWS, COMB_X, COMB_Y};
    use super::{fixed_base_mul, nibbles_be};
    use bigcurve::BigCurve;
    use bigcurve::curves::secp256k1::{Secp256k1, Secp256k1Scalar};
    use bignum::{BigNum, Secp256k1_Fr};

    fn assert_matches_generic_mul(be: [u8; 32]) {
        let expected =
            Secp256k1::one().mul(Secp256k1Scalar::from_bignum(Secp256k1_Fr::from_be_bytes(be)));
        assert(fixed_base_mul(nibbles_be(be)).eq(expected));
    }

    fn be_from_u32(value: u32) -> [u8; 32] {
        let mut be: [u8; 32] = [0; 32];
        let bytes: [u8; 4] = (value as Field).to_be_bytes();
        for i in 0..4 {
            be[28 + i] = bytes[i];
        }
        be
    }

    #[test]
    fn matches_generic_mul_for_small_scalars() {
        for k in 1..4 {
            assert_matches_generic_mul(be_from_u32(k));
        }
    }

    #[test]
    fn matches_generic_mul_for_the_resolver_key_fixture() {
        let mut be: [u8; 32] = [0; 32];
        for i in 0..8 {
            be[4 * i] = 0x12;
            be[4 * i + 1] = 0x34;
            be[4 * i + 2] = 0x56;
            be[4 * i + 3] = 0x78;
        }
        assert_matches_generic_mul(be);
    }

    /// Exercises the digit decomposition and the accumulation against the curve library. The k-th
    /// scalar puts digit `(i + k) % 16` in window `i`, so a scalar sweeps digit values across
    /// windows; `comb_table_matches_curve_library` is what checks the entries themselves. The top
    /// window is pinned to zero to keep every scalar well under the group order.
    #[test]
    fn matches_generic_mul_across_digit_rotations() {
        for k in 0..4 {
            let mut be: [u8; 32] = [0; 32];
            for i in 0..(COMB_WINDOWS - 1) {
                let digit = ((i + k) % COMB_ENTRIES) as u8;
                let byte_index = 31 - i / 2;
                be[byte_index] = if i % 2 == 0 {
                    be[byte_index] | digit
                } else {
                    be[byte_index] | (digit * 16)
                };
            }
            assert_matches_generic_mul(be);
        }
    }

    /// `SIGMA_i = 2^i * W` for a nonzero window and `-sum(SIGMA_i)` for window zero, where `W` is
    /// noir_bigcurve's offset generator.
    fn expected_offsets() -> [Secp256k1; COMB_WINDOWS] {
        let mut sigma: [Secp256k1; COMB_WINDOWS] = [Secp256k1::one(); COMB_WINDOWS];
        let mut doubling = Secp256k1::offset_generator();
        let mut tail_total = Secp256k1::point_at_infinity();
        for i in 1..COMB_WINDOWS {
            doubling = doubling + doubling;
            sigma[i] = doubling;
            tail_total = tail_total + doubling;
        }
        sigma[0] = std::ops::Neg::neg(tail_total);
        sigma
    }

    /// The committed constants must stay a pure function of noir_bigcurve's own generator and
    /// offset generator; this is the check that survives a curve-library bump.
    #[test]
    fn comb_table_matches_curve_library() {
        let sigma = expected_offsets();
        let mut window_base = Secp256k1::one();

        for i in 0..COMB_WINDOWS {
            let mut entry = sigma[i];
            for j in 0..COMB_ENTRIES {
                if j != 0 {
                    entry = entry + window_base;
                }
                assert(COMB_X[i][j] == entry.x);
                assert(COMB_Y[i][j] == entry.y);
            }
            for _ in 0..COMB_WINDOW_BITS {
                window_base = window_base + window_base;
            }
        }
    }

    /// The property `fixed_base_mul` relies on to skip a correction step.
    #[test]
    fn offsets_cancel() {
        let sigma = expected_offsets();
        let mut total = Secp256k1::point_at_infinity();
        for i in 0..COMB_WINDOWS {
            total = total + sigma[i];
        }
        assert(total.is_infinity);
    }
}
