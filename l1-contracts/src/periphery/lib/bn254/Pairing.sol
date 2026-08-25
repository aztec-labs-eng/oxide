// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {P} from "./Fp.sol";
import {Fp2} from "./Fp2.sol";
import {Fp12} from "./Fp12.sol";

/// @title The BN254 optimal ate pairing, returning the Fp12 value.
/// @dev Ported from noble-curves 1.9.7 (commit a0ac59846ee76c52f7c18886f4963e1211345d48), which is also the source
/// of test/fixtures/bn254_vectors.json and of the TypeScript reference in yarn-project/resolver-lib/src/bn254.ts.
/// The twist is D-type and the ate loop size is 6x + 2.
library Pairing {
  /// @dev `1/2 mod P`, for the doubling step.
  uint256 private constant HALF = 0x183227397098d014dc2822db40c0ac2ecbc0b548b438e5469e10460b6c3e7ea4;

  /// @dev `3/xi`, the `b` coefficient of the twist `E'/Fp2 : y^2 = x^3 + 3/xi`.
  uint256 private constant TWIST_B0 = 0x2b149d40ceb8aaae81be18991be06ac3b5b4c5e559dbefa33267e6dc24a138e5;
  uint256 private constant TWIST_B1 = 0x009713b03af0fed4cd2cafadeed8fdf4a74fa084e52d1852e4a2bd0685c315d2;

  /// @dev `xi^((P-1)/3)` and `xi^((P-1)/2)`, the coefficients of the Frobenius on the twist.
  uint256 private constant PSI_X0 = 0x2fb347984f7911f74c0bec3cf559b143b78cc310c2c3330c99e39557176f553d;
  uint256 private constant PSI_X1 = 0x16c9e55061ebae204ba4cc8bd75a079432ae2a1d0b7c9dce1665d51c640fcba2;
  uint256 private constant PSI_Y0 = 0x063cf305489af5dcdc5ec698b6e2f9b9dbaae0eda9c95998dc54014671a0135a;
  uint256 private constant PSI_Y1 = 0x07c03cbcac41049a0704b5a7ec796f2b21807dc98fa25bd282d37f632623b0e3;

  /// @dev The 65 low signed digits of `6x + 2`, most significant first, two bits each: `00` is 0, `01` is +1
  /// and `10` is -1. The leading +1 is implicit, because the Miller loop starts with the running point at `Q`.
  uint256 private constant ATE_NAF = 0x84088084820010842008408810208440;
  uint256 private constant ATE_NAF_DIGITS = 65;

  /// @dev The curve seed `x`, and its bit length, for the cyclotomic exponentiation.
  uint256 private constant BN_X = 0x44e992b44a6909f1;
  uint256 private constant BN_X_BITS = 63;

  /// @dev `6x^2`, and its bit length. `P` reduces to this mod `R`, so `psi` acts as `[6x^2]` on the subgroup.
  uint256 private constant SIX_X_SQUARED = 0x6f4d8248eeb859fbf83e9682e87cfd46;
  uint256 private constant SIX_X_SQUARED_BITS = 127;

  /// @dev The G1 point is not on the curve, or is the point at infinity.
  error InvalidG1Point();
  /// @dev The G2 point is not on the twist curve, or is the point at infinity.
  error InvalidG2Point();
  /// @dev The G2 point is on the twist curve but outside the order-`R` subgroup.
  error G2PointOutsideSubgroup();
  
  /// @dev Reverts unless both points are on their curve and neither is the point at infinity.
  function pairing(uint256[2] memory p, uint256[4] memory q) public view returns (uint256[12] memory) {
    requireG1(p);
    requireG2InSubgroup(q);
    return finalExponentiate(millerLoop(p, q));
  }

  function pairingSerialized(uint256[2] memory p, uint256[4] memory q) public view returns (bytes memory) {
    return serialize(pairing(p, q));
  }

  /// @notice Write `s` as the 384 bytes both scalar derivations hash: the six Fp2 coefficients c00, c01, c02, c10, c11
  /// and c12, each as the imaginary limb then the real limb, which is the Fp2 order EIP-197 uses.
  function serialize(uint256[12] memory s) internal pure returns (bytes memory out) {
    out = new bytes(384);
    for (uint256 i = 0; i < 12; i += 2) {
      (uint256 re, uint256 im) = (s[i], s[i + 1]);
      assembly ("memory-safe") {
        let ptr := add(add(out, 32), mul(i, 32))
        mstore(ptr, im)
        mstore(add(ptr, 32), re)
      }
    }
  }

  /// @notice Reverts unless `p` is on the curve `y^2 = x^3 + 3` and is not the point at infinity.
  /// @dev G1 has cofactor 1, so a point on the curve is in the order-`R` subgroup.
  function requireG1(uint256[2] memory p) internal pure {
    uint256 x = p[0];
    uint256 y = p[1];
    if (x >= P || y >= P || (x == 0 && y == 0)) revert InvalidG1Point();
    if (mulmod(y, y, P) != addmod(mulmod(x, mulmod(x, x, P), P), 3, P)) revert InvalidG1Point();
  }

  /// @notice Reverts unless `q` is on the twist curve and is not the point at infinity.
  /// @dev The twist has a large cofactor, so this on-curve check does not put `q` in the order-`R` subgroup. Use
  /// `requireG2InSubgroup` where `q` is untrusted.
  function requireG2(uint256[4] memory q) internal pure {
    if (q[0] >= P || q[1] >= P || q[2] >= P || q[3] >= P) revert InvalidG2Point();
    if (q[0] == 0 && q[1] == 0 && q[2] == 0 && q[3] == 0) revert InvalidG2Point();
    (uint256 yy0, uint256 yy1) = Fp2.sqr(q[2], q[3]);
    (uint256 xx0, uint256 xx1) = Fp2.sqr(q[0], q[1]);
    (xx0, xx1) = Fp2.mul(xx0, xx1, q[0], q[1]);
    (xx0, xx1) = Fp2.add(xx0, xx1, TWIST_B0, TWIST_B1);
    if (yy0 != xx0 || yy1 != xx1) revert InvalidG2Point();
  }

  /// @notice Reverts unless `q` is on the twist curve and in the order-`R` subgroup.
  /// @dev Tests `psi(q) == [6x^2]q`, which holds exactly on the subgroup. From noble's `isTorsionFree`:
  /// https://github.com/paulmillr/noble-curves/blob/a0ac59846ee76c52f7c18886f4963e1211345d48/src/bn254.ts#L205
  function requireG2InSubgroup(uint256[4] memory q) internal pure {
    requireG2(q);
    uint256[6] memory t = _mulBySixXSquared(q);
    if (t[4] == 0 && t[5] == 0) revert G2PointOutsideSubgroup();
    (uint256 ex0, uint256 ex1, uint256 ey0, uint256 ey1) = _psi(q[0], q[1], q[2], q[3]);
    // `t` is projective and `psi(q)` is affine, so scale `psi(q)` by `t`'s z before comparing.
    (ex0, ex1) = Fp2.mul(ex0, ex1, t[4], t[5]);
    (ey0, ey1) = Fp2.mul(ey0, ey1, t[4], t[5]);
    if (t[0] != ex0 || t[1] != ex1 || t[2] != ey0 || t[3] != ey1) revert G2PointOutsideSubgroup();
  }

  /// @dev `[6x^2]q` in projective coordinates, over the Miller loop's own steps with their lines discarded.
  function _mulBySixXSquared(uint256[4] memory q) private pure returns (uint256[6] memory t) {
    // The top bit of `6x^2` is implicit, because `t` starts at `q`.
    t = [q[0], q[1], q[2], q[3], 1, 0];
    for (uint256 i = SIX_X_SQUARED_BITS - 1; i > 0; i--) {
      _double(t);
      if ((SIX_X_SQUARED >> (i - 1)) & 1 == 1) {
        uint256[6] memory l = _add(t, q);
        // `l[4..5]` is `x - qx*z`, which vanishes only where the mixed addition has no answer. A point of order
        // `R` never reaches that, so reverting cannot reject a subgroup member.
        if (l[4] == 0 && l[5] == 0) revert G2PointOutsideSubgroup();
      }
    }
  }

  /// @dev Raise `a` to `BN_X`, with cyclotomic squarings.
  function _cyclotomicExp(uint256[12] memory a) private pure returns (uint256[12] memory z) {
    z = Fp12.one();
    for (uint256 i = BN_X_BITS; i > 0; i--) {
      z = Fp12.cyclotomicSquare(z);
      if ((BN_X >> (i - 1)) & 1 == 1) {
        z = Fp12.mul(z, a);
      }
    }
  }

  /// @dev Raise `a` to `-BN_X`. The seed is positive, so this conjugates `a^BN_X`.
  function _powMinusX(uint256[12] memory a) private pure returns (uint256[12] memory) {
    return Fp12.conjugate(_cyclotomicExp(a));
  }

  /// @notice Raise `f` to `gamma*(P^12 - 1)/R`, for gamma = 2x(6x^2 + 3x + 1), so a Miller loop output becomes
  /// `e(p, q)^gamma`. A fixed power of the pairing is still bilinear and non-degenerate.
  function finalExponentiate(uint256[12] memory f) internal view returns (uint256[12] memory) {
    // Easy part, the exponent `(P^6 - 1)(P^2 + 1)`: r = frobenius(s, 2) * s, for s = conjugate(f) / f.
    uint256[12] memory r;
    {
      uint256[12] memory s = Fp12.mul(Fp12.conjugate(f), Fp12.inv(f));
      r = Fp12.mul(Fp12.frobenius(s, 2), s);
    }

    // Hard part, the exponent `gamma*(P^4 - P^2 + 1)/R`, over noble's addition chain for BN curves:
    // https://github.com/paulmillr/noble-curves/blob/a0ac59846ee76c52f7c18886f4963e1211345d48/src/bn254.ts#L102-L119
    uint256[12] memory y1 = Fp12.cyclotomicSquare(_powMinusX(r));
    uint256[12] memory y2 = Fp12.mul(Fp12.cyclotomicSquare(y1), y1);
    uint256[12] memory y4 = _powMinusX(y2);
    uint256[12] memory y8;
    {
      uint256[12] memory y6 = _powMinusX(Fp12.cyclotomicSquare(y4));
      y8 = Fp12.mul(Fp12.mul(Fp12.conjugate(y6), y4), Fp12.conjugate(y2));
    }
    uint256[12] memory y9 = Fp12.mul(y8, y1);

    // result = frobenius(conjugate(r) * y9, 3) * frobenius(y8, 2) * frobenius(y9, 1) * (y8 * y4 * r)
    uint256[12] memory acc = Fp12.mul(Fp12.mul(y8, y4), r);
    acc = Fp12.mul(Fp12.frobenius(y9, 1), acc);
    acc = Fp12.mul(Fp12.frobenius(y8, 2), acc);
    return Fp12.mul(Fp12.frobenius(Fp12.mul(Fp12.conjugate(r), y9), 3), acc);
  }

  /// @notice The optimal ate Miller loop, without the final exponentiation. A product of pairings shares one
  /// `finalExponentiate` across several of these.
  /// @dev Performs no point validation; `pairing` checks `p` and `q` first. `t` holds the running projective
  /// point `[x0, x1, y0, y1, z0, z1]`.
  function millerLoop(uint256[2] memory p, uint256[4] memory q) internal pure returns (uint256[12] memory f) {
    f = Fp12.one();
    uint256[6] memory t = [q[0], q[1], q[2], q[3], 1, 0];

    for (uint256 i = ATE_NAF_DIGITS; i > 0; i--) {
      f = Fp12.sqr(f);
      f = _line(f, _double(t), p);
      uint256 digit = (ATE_NAF >> ((i - 1) * 2)) & 3;
      if (digit != 0) {
        // Digit `10` is -1, so it adds `-Q`.
        (uint256 y0, uint256 y1) = digit == 1 ? (q[2], q[3]) : Fp2.neg(q[2], q[3]);
        f = _line(f, _add(t, [q[0], q[1], y0, y1]), p);
      }
    }

    // Two more lines, through `psi(Q)` and `-psi^2(Q)`, complete the optimal ate pairing on a BN curve.
    (uint256 sx0, uint256 sx1, uint256 sy0, uint256 sy1) = _psi(q[0], q[1], q[2], q[3]);
    f = _line(f, _add(t, [sx0, sx1, sy0, sy1]), p);
    (sx0, sx1, sy0, sy1) = _psi(sx0, sx1, sy0, sy1);
    (sy0, sy1) = Fp2.neg(sy0, sy1);
    f = _line(f, _add(t, [sx0, sx1, sy0, sy1]), p);
  }

  /// @dev Multiply `f` by the line evaluated at `p`. The D-type twist scales two of the three coefficients by a
  /// coordinate of `p` and reorders them for `Fp12.mul034`.
  function _line(uint256[12] memory f, uint256[6] memory l, uint256[2] memory p)
    private
    pure
    returns (uint256[12] memory)
  {
    (uint256 c00, uint256 c01) = (l[0], l[1]);
    (l[0], l[1]) = Fp2.mulByFp(l[4], l[5], p[1]);
    (l[2], l[3]) = Fp2.mulByFp(l[2], l[3], p[0]);
    (l[4], l[5]) = (c00, c01);
    return Fp12.mul034(f, l);
  }

  /// @dev The Frobenius lifted to the twist: `psi(x, y) = (x^P * PSI_X, y^P * PSI_Y)`. From noble's `psi`:
  /// https://github.com/paulmillr/noble-curves/blob/a0ac59846ee76c52f7c18886f4963e1211345d48/src/abstract/tower.ts#L110-L117
  function _psi(uint256 x0, uint256 x1, uint256 y0, uint256 y1)
    private
    pure
    returns (uint256, uint256, uint256, uint256)
  {
    (uint256 a0, uint256 a1) = Fp2.frobenius(x0, x1);
    (a0, a1) = Fp2.mul(a0, a1, PSI_X0, PSI_X1);
    (uint256 b0, uint256 b1) = Fp2.frobenius(y0, y1);
    (b0, b1) = Fp2.mul(b0, b1, PSI_Y0, PSI_Y1);
    return (a0, a1, b0, b1);
  }

  /// @dev Double `t` in place and return the tangent line coefficients. From noble's `pointDouble`:
  /// https://github.com/paulmillr/noble-curves/blob/a0ac59846ee76c52f7c18886f4963e1211345d48/src/abstract/bls.ts#L313-L329
  function _double(uint256[6] memory t) private pure returns (uint256[6] memory l) {
    // t0 = y^2 and t2 = 3 * z^2 * b'. The chain writes `3 * t2` inline, to hold fewer stack slots.
    (uint256 t00, uint256 t01) = Fp2.sqr(t[2], t[3]);
    uint256 t20;
    uint256 t21;
    uint256 t10;
    uint256 t11;
    {
      (t10, t11) = Fp2.sqr(t[4], t[5]);
      (t20, t21) = Fp2.mul(mulmod(3, t10, P), mulmod(3, t11, P), TWIST_B0, TWIST_B1);
    }

    {
      // t4 = (y + z)^2 - z^2 - y^2, which both the line and the new z use.
      uint256 t40;
      uint256 t41;
      {
        (t40, t41) = Fp2.sqr(addmod(t[2], t[4], P), addmod(t[3], t[5], P));
        (t40, t41) = Fp2.sub(t40, t41, t10, t11);
        (t40, t41) = Fp2.sub(t40, t41, t00, t01);
      }
      (l[0], l[1]) = Fp2.sub(t20, t21, t00, t01);
      {
        (uint256 x0, uint256 x1) = Fp2.sqr(t[0], t[1]);
        (l[2], l[3]) = (mulmod(3, x0, P), mulmod(3, x1, P));
      }
      (l[4], l[5]) = Fp2.neg(t40, t41);
      // z = t0 * t4. Nothing after this reads the old z.
      (t[4], t[5]) = Fp2.mul(t00, t01, t40, t41);
    }

    {
      // x = (t0 - 3 * t2) * x * y / 2, the last use of the old x and y.
      (uint256 a0, uint256 a1) = Fp2.sub(t00, t01, mulmod(3, t20, P), mulmod(3, t21, P));
      (a0, a1) = Fp2.mul(a0, a1, t[0], t[1]);
      (a0, a1) = Fp2.mul(a0, a1, t[2], t[3]);
      (t[0], t[1]) = Fp2.mulByFp(a0, a1, HALF);
    }
    {
      // y = ((t0 + 3 * t2) / 2)^2 - 3 * t2^2
      (uint256 a0, uint256 a1) = Fp2.add(t00, t01, mulmod(3, t20, P), mulmod(3, t21, P));
      (a0, a1) = Fp2.mulByFp(a0, a1, HALF);
      (a0, a1) = Fp2.sqr(a0, a1);
      (t20, t21) = Fp2.sqr(t20, t21);
      (t[2], t[3]) = Fp2.sub(a0, a1, mulmod(3, t20, P), mulmod(3, t21, P));
    }
  }

  /// @dev Add `q` to `t` in place and return the line coefficients. From noble's `pointAdd`:
  /// https://github.com/paulmillr/noble-curves/blob/a0ac59846ee76c52f7c18886f4963e1211345d48/src/abstract/bls.ts#L330-L348
  /// @dev `t1` lives in `l[4..5]` instead of on the stack, which is where the line needs it anyway.
  function _add(uint256[6] memory t, uint256[4] memory q) private pure returns (uint256[6] memory l) {
    // t0 = y - qy * z, and t1 = x - qx * z in the line buffer.
    uint256 t00;
    uint256 t01;
    {
      (uint256 a0, uint256 a1) = Fp2.mul(q[2], q[3], t[4], t[5]);
      (t00, t01) = Fp2.sub(t[2], t[3], a0, a1);
    }
    {
      (uint256 a0, uint256 a1) = Fp2.mul(q[0], q[1], t[4], t[5]);
      (l[4], l[5]) = Fp2.sub(t[0], t[1], a0, a1);
    }
    {
      (uint256 a0, uint256 a1) = Fp2.mul(t00, t01, q[0], q[1]);
      (uint256 b0, uint256 b1) = Fp2.mul(l[4], l[5], q[2], q[3]);
      (l[0], l[1]) = Fp2.sub(a0, a1, b0, b1);
    }
    (l[2], l[3]) = Fp2.neg(t00, t01);
    _addUpdate(t, l, t00, t01);
  }

  /// @dev The point update of `_add`, split out to keep each half inside the stack limit.
  function _addUpdate(uint256[6] memory t, uint256[6] memory l, uint256 t00, uint256 t01) private pure {
    uint256 t30;
    uint256 t31;
    uint256 t40;
    uint256 t41;
    {
      (uint256 t20, uint256 t21) = Fp2.sqr(l[4], l[5]);
      (t30, t31) = Fp2.mul(t20, t21, l[4], l[5]);
      (t40, t41) = Fp2.mul(t20, t21, t[0], t[1]);
    }

    // t5 = t3 - 2 * t4 + t0^2 * z
    uint256 t50;
    uint256 t51;
    {
      (uint256 a0, uint256 a1) = Fp2.sqr(t00, t01);
      (a0, a1) = Fp2.mul(a0, a1, t[4], t[5]);
      (a0, a1) = Fp2.add(a0, a1, t30, t31);
      (t50, t51) = Fp2.sub(a0, a1, addmod(t40, t40, P), addmod(t41, t41, P));
    }

    _addY(t, t00, t01, t30, t31, t40, t41, t50, t51);
    (t[4], t[5]) = Fp2.mul(t[4], t[5], t30, t31);
    (t[0], t[1]) = Fp2.mul(l[4], l[5], t50, t51);
  }

  /// @dev `y = (t4 - t5) * t0 - t3 * y`.
  function _addY(
    uint256[6] memory t,
    uint256 t00,
    uint256 t01,
    uint256 t30,
    uint256 t31,
    uint256 t40,
    uint256 t41,
    uint256 t50,
    uint256 t51
  ) private pure {
    // `t3 * y` comes first, while the stack is shallow enough to reach `t`.
    (uint256 b0, uint256 b1) = Fp2.mul(t30, t31, t[2], t[3]);
    (uint256 a0, uint256 a1) = Fp2.sub(t40, t41, t50, t51);
    (a0, a1) = Fp2.mul(a0, a1, t00, t01);
    (t[2], t[3]) = Fp2.sub(a0, a1, b0, b1);
  }
}
