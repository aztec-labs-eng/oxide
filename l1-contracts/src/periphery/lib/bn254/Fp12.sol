// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {P, UnsupportedFrobeniusPower} from "./Fp.sol";
import {Fp2} from "./Fp2.sol";
import {Fp6} from "./Fp6.sol";

/// @title Fp12 = Fp6[w] / (w^2 - v).
/// @dev An element c0 + c1*w is a pair of Fp6 buffers, carried as one twelve-word buffer, c0 then c1.
/// Fully copied from noble-curves _Field12
/// https://github.com/paulmillr/noble-curves/blob/d5b95e489a418b1deb7862755dda5ef0db342acb/src/abstract/tower.ts#L822
library Fp12 {
  /// @dev `xi^((P^k-1)/6)`, the Fp12 Frobenius coefficient of `w`, for k = 1, 2 and 3.
  uint256 private constant FROB12_1_0 = 0x1284b71c2865a7dfe8b99fdd76e68b605c521e08292f2176d60b35dadcc9e470;
  uint256 private constant FROB12_1_1 = 0x246996f3b4fae7e6a6327cfe12150b8e747992778eeec7e5ca5cf05f80f362ac;
  uint256 private constant FROB12_2_0 = 0x30644e72e131a0295e6dd9e7e0acccb0c28f069fbb966e3de4bd44e5607cfd49;
  uint256 private constant FROB12_3_0 = 0x19dc81cfcc82e4bbefe9608cd0acaa90894cb38dbe55d24ae86f7d391ed4a67f;
  uint256 private constant FROB12_3_1 = 0x00abf8b60be77d7306cbeee33576139d7f03a5e397d439ec7694aa2bf4c0c101;

  /// @dev A zero-copy view of one Fp6 half of `a`. Half 0 is `c0`, half 1 is `c1`.
  function _half(uint256[12] memory a, uint256 which) private pure returns (uint256[6] memory r) {
    assembly ("memory-safe") {
      r := add(a, mul(which, 0xc0))
    }
  }

  /// @dev Copy `v` into one Fp6 half of `r`.
  function _setHalf(uint256[12] memory r, uint256 which, uint256[6] memory v) private pure {
    uint256 base = which * 6;
    for (uint256 i = 0; i < 6; i++) {
      r[base + i] = v[i];
    }
  }

  function one() internal pure returns (uint256[12] memory r) {
    r[0] = 1;
  }

  function mul(uint256[12] memory a, uint256[12] memory b) internal pure returns (uint256[12] memory r) {
    uint256[6] memory t0 = Fp6.mul(_half(a, 0), _half(b, 0));
    uint256[6] memory t1 = Fp6.mul(_half(a, 1), _half(b, 1));
    _setHalf(r, 0, Fp6.add(t0, Fp6.mulByNonresidue(t1)));
    uint256[6] memory cross = Fp6.mul(Fp6.add(_half(a, 0), _half(a, 1)), Fp6.add(_half(b, 0), _half(b, 1)));
    _setHalf(r, 1, Fp6.sub(cross, Fp6.add(t0, t1)));
  }

  function sqr(uint256[12] memory a) internal pure returns (uint256[12] memory r) {
    uint256[6] memory ab = Fp6.mul(_half(a, 0), _half(a, 1));
    // c0 = (v * a1 + a0) * (a0 + a1) - ab - v * ab
    uint256[6] memory left = Fp6.add(Fp6.mulByNonresidue(_half(a, 1)), _half(a, 0));
    uint256[6] memory prod = Fp6.mul(left, Fp6.add(_half(a, 0), _half(a, 1)));
    _setHalf(r, 0, Fp6.sub(Fp6.sub(prod, ab), Fp6.mulByNonresidue(ab)));
    _setHalf(r, 1, Fp6.add(ab, ab));
  }

  function inv(uint256[12] memory a) internal view returns (uint256[12] memory r) {
    uint256[6] memory t = Fp6.inv(Fp6.sub(Fp6.sqr(_half(a, 0)), Fp6.mulByNonresidue(Fp6.sqr(_half(a, 1)))));
    _setHalf(r, 0, Fp6.mul(_half(a, 0), t));
    _setHalf(r, 1, Fp6.neg(Fp6.mul(_half(a, 1), t)));
  }

  function conjugate(uint256[12] memory a) internal pure returns (uint256[12] memory r) {
    _setHalf(r, 0, _half(a, 0));
    _setHalf(r, 1, Fp6.neg(_half(a, 1)));
  }

  /// @dev Raise to `P^power`, for power 1, 2, 3 or 6.
  function frobenius(uint256[12] memory a, uint256 power) internal pure returns (uint256[12] memory r) {
    if (power == 6) return conjugate(a);
    _setHalf(r, 0, Fp6.frobenius(_half(a, 0), power));
    (uint256 k0, uint256 k1) = _frobeniusCoefficient(power);
    _setHalf(r, 1, Fp6.mulByFp2(Fp6.frobenius(_half(a, 1), power), k0, k1));
  }

  function _frobeniusCoefficient(uint256 power) private pure returns (uint256, uint256) {
    if (power == 1) return (FROB12_1_0, FROB12_1_1);
    if (power == 2) return (FROB12_2_0, 0);
    if (power == 3) return (FROB12_3_0, FROB12_3_1);
    revert UnsupportedFrobeniusPower();
  }

  /// @dev Multiply by the sparse `l0 + l1*w + l2*v*w`, where `l` holds the three Fp2 coefficients of a line.
  function mul034(uint256[12] memory a, uint256[6] memory l) internal pure returns (uint256[12] memory r) {
    uint256[6] memory x = Fp6.mulByFp2(_half(a, 0), l[0], l[1]);
    uint256[6] memory y = Fp6.mul01(_half(a, 1), [l[2], l[3], l[4], l[5]]);
    uint256[6] memory e =
      Fp6.mul01(Fp6.add(_half(a, 0), _half(a, 1)), [addmod(l[0], l[2], P), addmod(l[1], l[3], P), l[4], l[5]]);
    _setHalf(r, 0, Fp6.add(Fp6.mulByNonresidue(y), x));
    _setHalf(r, 1, Fp6.sub(e, Fp6.add(x, y)));
  }

  /// @dev Square in the cyclotomic subgroup, where every pairing output lies: https://eprint.iacr.org/2009/565.
  /// Each Fp4 square feeds its two output slots at once, to keep the stack shallow.
  function cyclotomicSquare(uint256[12] memory a) internal pure returns (uint256[12] memory r) {
    {
      (uint256 t30, uint256 t31, uint256 t40, uint256 t41) = _fp4Square(a[0], a[1], a[8], a[9]);
      (r[0], r[1]) = _tripleMinus(t30, t31, a[0], a[1]);
      (r[8], r[9]) = _triplePlus(t40, t41, a[8], a[9]);
    }
    {
      (uint256 t50, uint256 t51, uint256 t60, uint256 t61) = _fp4Square(a[6], a[7], a[4], a[5]);
      (r[2], r[3]) = _tripleMinus(t50, t51, a[2], a[3]);
      (r[10], r[11]) = _triplePlus(t60, t61, a[10], a[11]);
    }
    {
      (uint256 t70, uint256 t71, uint256 t80, uint256 t81) = _fp4Square(a[2], a[3], a[10], a[11]);
      (r[4], r[5]) = _tripleMinus(t70, t71, a[4], a[5]);
      (t80, t81) = Fp2.mulByNonresidue(t80, t81);
      (r[6], r[7]) = _triplePlus(t80, t81, a[6], a[7]);
    }
  }

  /// @dev `2 * (t - c) + t`.
  function _tripleMinus(uint256 t0, uint256 t1, uint256 c0, uint256 c1) private pure returns (uint256, uint256) {
    (uint256 x0, uint256 x1) = Fp2.sub(t0, t1, c0, c1);
    return (addmod(addmod(x0, x0, P), t0, P), addmod(addmod(x1, x1, P), t1, P));
  }

  /// @dev `2 * (t + c) + t`.
  function _triplePlus(uint256 t0, uint256 t1, uint256 c0, uint256 c1) private pure returns (uint256, uint256) {
    uint256 x0 = addmod(t0, c0, P);
    uint256 x1 = addmod(t1, c1, P);
    return (addmod(addmod(x0, x0, P), t0, P), addmod(addmod(x1, x1, P), t1, P));
  }

  /// @dev Square in Fp4: returns `(xi * b^2 + a^2, (a + b)^2 - a^2 - b^2)`.
  function _fp4Square(uint256 a0, uint256 a1, uint256 b0, uint256 b1)
    private
    pure
    returns (uint256, uint256, uint256, uint256)
  {
    // `(a + b)^2` comes first, so that `a` and `b` leave the stack early.
    (uint256 s0, uint256 s1) = Fp2.sqr(addmod(a0, b0, P), addmod(a1, b1, P));
    (uint256 aa0, uint256 aa1) = Fp2.sqr(a0, a1);
    (uint256 bb0, uint256 bb1) = Fp2.sqr(b0, b1);
    (s0, s1) = Fp2.sub(s0, s1, aa0, aa1);
    (s0, s1) = Fp2.sub(s0, s1, bb0, bb1);
    (bb0, bb1) = Fp2.mulByNonresidue(bb0, bb1);
    (bb0, bb1) = Fp2.add(bb0, bb1, aa0, aa1);
    return (bb0, bb1, s0, s1);
  }
}
