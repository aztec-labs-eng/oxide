// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {P, UnsupportedFrobeniusPower} from "./Fp.sol";
import {Fp2} from "./Fp2.sol";

/// @title Fp6 = Fp2[v] / (v^3 - xi), for the nonresidue xi = 9 + u.
/// @dev An element c0 + c1*v + c2*v^2 is the six-word buffer [c0.c0, c0.c1, c1.c0, c1.c1, c2.c0, c2.c1].
/// Fully copied from noble-curves _Field6
/// https://github.com/paulmillr/noble-curves/blob/d5b95e489a418b1deb7862755dda5ef0db342acb/src/abstract/tower.ts#L563
library Fp6 {
  /// @dev `xi^((P^k-1)/3)`, the Fp6 Frobenius coefficient of `v`, for k = 1, 2 and 3.
  uint256 private constant FROB6A_1_0 = 0x2fb347984f7911f74c0bec3cf559b143b78cc310c2c3330c99e39557176f553d;
  uint256 private constant FROB6A_1_1 = 0x16c9e55061ebae204ba4cc8bd75a079432ae2a1d0b7c9dce1665d51c640fcba2;
  uint256 private constant FROB6A_2_0 = 0x30644e72e131a0295e6dd9e7e0acccb0c28f069fbb966e3de4bd44e5607cfd48;
  uint256 private constant FROB6A_3_0 = 0x0856e078b755ef0abaff1c77959f25ac805ffd3d5d6942d37b746ee87bdcfb6d;
  uint256 private constant FROB6A_3_1 = 0x04f1de41b3d1766fa9f30e6dec26094f0fdf31bf98ff2631380cab2baaa586de;

  /// @dev `xi^(2(P^k-1)/3)`, the Fp6 Frobenius coefficient of `v^2`, for k = 1, 2 and 3.
  uint256 private constant FROB6B_1_0 = 0x05b54f5e64eea80180f3c0b75a181e84d33365f7be94ec72848a1f55921ea762;
  uint256 private constant FROB6B_1_1 = 0x2c145edbe7fd8aee9f3a80b03b0b1c923685d2ea1bdec763c13b4711cd2b8126;
  uint256 private constant FROB6B_2_0 = 0x000000000000000059e26bcea0d48bacd4f263f1acdb5c4f5763473177fffffe;
  uint256 private constant FROB6B_3_0 = 0x0bc58c6611c08dab19bee0f7b5b2444ee633094575b06bcb0e1a92bc3ccbf066;
  uint256 private constant FROB6B_3_1 = 0x23d5e999e1910a12feb0f6ef0cd21d04a44a9e08737f96e55fe3ed9d730c239f;

  /// @dev The element-wise Fp6 helpers are unrolled: loop control costs more than the six operations it guards.
  function add(uint256[6] memory a, uint256[6] memory b) internal pure returns (uint256[6] memory r) {
    r[0] = addmod(a[0], b[0], P);
    r[1] = addmod(a[1], b[1], P);
    r[2] = addmod(a[2], b[2], P);
    r[3] = addmod(a[3], b[3], P);
    r[4] = addmod(a[4], b[4], P);
    r[5] = addmod(a[5], b[5], P);
  }

  function sub(uint256[6] memory a, uint256[6] memory b) internal pure returns (uint256[6] memory r) {
    unchecked {
      r[0] = addmod(a[0], P - b[0], P);
      r[1] = addmod(a[1], P - b[1], P);
      r[2] = addmod(a[2], P - b[2], P);
      r[3] = addmod(a[3], P - b[3], P);
      r[4] = addmod(a[4], P - b[4], P);
      r[5] = addmod(a[5], P - b[5], P);
    }
  }

  function neg(uint256[6] memory a) internal pure returns (uint256[6] memory r) {
    unchecked {
      r[0] = a[0] == 0 ? 0 : P - a[0];
      r[1] = a[1] == 0 ? 0 : P - a[1];
      r[2] = a[2] == 0 ? 0 : P - a[2];
      r[3] = a[3] == 0 ? 0 : P - a[3];
      r[4] = a[4] == 0 ? 0 : P - a[4];
      r[5] = a[5] == 0 ? 0 : P - a[5];
    }
  }

  function mul(uint256[6] memory a, uint256[6] memory b) internal pure returns (uint256[6] memory r) {
    (uint256 t00, uint256 t01) = Fp2.mul(a[0], a[1], b[0], b[1]);
    (uint256 t10, uint256 t11) = Fp2.mul(a[2], a[3], b[2], b[3]);
    (uint256 t20, uint256 t21) = Fp2.mul(a[4], a[5], b[4], b[5]);
    {
      // c0 = t0 + xi * ((a1 + a2) * (b1 + b2) - t1 - t2)
      (uint256 x0, uint256 x1) =
        Fp2.mul(addmod(a[2], a[4], P), addmod(a[3], a[5], P), addmod(b[2], b[4], P), addmod(b[3], b[5], P));
      (x0, x1) = Fp2.sub(x0, x1, addmod(t10, t20, P), addmod(t11, t21, P));
      (x0, x1) = Fp2.mulByNonresidue(x0, x1);
      (r[0], r[1]) = Fp2.add(t00, t01, x0, x1);
    }
    {
      // c1 = (a0 + a1) * (b0 + b1) - t0 - t1 + xi * t2
      (uint256 x0, uint256 x1) =
        Fp2.mul(addmod(a[0], a[2], P), addmod(a[1], a[3], P), addmod(b[0], b[2], P), addmod(b[1], b[3], P));
      (x0, x1) = Fp2.sub(x0, x1, addmod(t00, t10, P), addmod(t01, t11, P));
      (uint256 n0, uint256 n1) = Fp2.mulByNonresidue(t20, t21);
      (r[2], r[3]) = Fp2.add(x0, x1, n0, n1);
    }
    {
      // c2 = t1 + (a0 + a2) * (b0 + b2) - t0 - t2
      (uint256 x0, uint256 x1) =
        Fp2.mul(addmod(a[0], a[4], P), addmod(a[1], a[5], P), addmod(b[0], b[4], P), addmod(b[1], b[5], P));
      (x0, x1) = Fp2.add(x0, x1, t10, t11);
      (r[4], r[5]) = Fp2.sub(x0, x1, addmod(t00, t20, P), addmod(t01, t21, P));
    }
  }

  function sqr(uint256[6] memory a) internal pure returns (uint256[6] memory r) {
    (uint256 t00, uint256 t01) = Fp2.sqr(a[0], a[1]);
    (uint256 t10, uint256 t11) = Fp2.mul(a[0], a[1], a[2], a[3]);
    (t10, t11) = (addmod(t10, t10, P), addmod(t11, t11, P));
    (uint256 t30, uint256 t31) = Fp2.mul(a[2], a[3], a[4], a[5]);
    (t30, t31) = (addmod(t30, t30, P), addmod(t31, t31, P));
    (uint256 t40, uint256 t41) = Fp2.sqr(a[4], a[5]);
    {
      (uint256 x0, uint256 x1) = Fp2.mulByNonresidue(t30, t31);
      (r[0], r[1]) = Fp2.add(x0, x1, t00, t01);
    }
    {
      (uint256 x0, uint256 x1) = Fp2.mulByNonresidue(t40, t41);
      (r[2], r[3]) = Fp2.add(x0, x1, t10, t11);
    }
    {
      // c2 = t1 + (a0 - a1 + a2)^2 + t3 - t0 - t4
      (uint256 x0, uint256 x1) = Fp2.sub(a[0], a[1], a[2], a[3]);
      (x0, x1) = Fp2.add(x0, x1, a[4], a[5]);
      (x0, x1) = Fp2.sqr(x0, x1);
      (x0, x1) = Fp2.add(x0, x1, t10, t11);
      (x0, x1) = Fp2.add(x0, x1, t30, t31);
      (x0, x1) = Fp2.sub(x0, x1, t00, t01);
      (r[4], r[5]) = Fp2.sub(x0, x1, t40, t41);
    }
  }

  function inv(uint256[6] memory a) internal view returns (uint256[6] memory r) {
    // t0 = a0^2 - xi * a2 * a1
    (uint256 t00, uint256 t01) = Fp2.mul(a[4], a[5], a[2], a[3]);
    (t00, t01) = Fp2.mulByNonresidue(t00, t01);
    {
      (uint256 s0, uint256 s1) = Fp2.sqr(a[0], a[1]);
      (t00, t01) = Fp2.sub(s0, s1, t00, t01);
    }
    // t1 = xi * a2^2 - a0 * a1
    (uint256 t10, uint256 t11) = Fp2.sqr(a[4], a[5]);
    (t10, t11) = Fp2.mulByNonresidue(t10, t11);
    {
      (uint256 s0, uint256 s1) = Fp2.mul(a[0], a[1], a[2], a[3]);
      (t10, t11) = Fp2.sub(t10, t11, s0, s1);
    }
    // t2 = a1^2 - a0 * a2
    (uint256 t20, uint256 t21) = Fp2.sqr(a[2], a[3]);
    {
      (uint256 s0, uint256 s1) = Fp2.mul(a[0], a[1], a[4], a[5]);
      (t20, t21) = Fp2.sub(t20, t21, s0, s1);
    }
    // t4 = 1 / (xi * (a2 * t1 + a1 * t2) + a0 * t0)
    uint256 t40;
    uint256 t41;
    {
      (uint256 x0, uint256 x1) = Fp2.mul(a[4], a[5], t10, t11);
      (uint256 y0, uint256 y1) = Fp2.mul(a[2], a[3], t20, t21);
      (x0, x1) = Fp2.add(x0, x1, y0, y1);
      (x0, x1) = Fp2.mulByNonresidue(x0, x1);
      (y0, y1) = Fp2.mul(a[0], a[1], t00, t01);
      (x0, x1) = Fp2.add(x0, x1, y0, y1);
      (t40, t41) = Fp2.inv(x0, x1);
    }
    (r[0], r[1]) = Fp2.mul(t40, t41, t00, t01);
    (r[2], r[3]) = Fp2.mul(t40, t41, t10, t11);
    (r[4], r[5]) = Fp2.mul(t40, t41, t20, t21);
  }

  /// @dev Multiply by `v`: `(a0, a1, a2) -> (xi * a2, a0, a1)`.
  function mulByNonresidue(uint256[6] memory a) internal pure returns (uint256[6] memory r) {
    (r[0], r[1]) = Fp2.mulByNonresidue(a[4], a[5]);
    (r[2], r[3]) = (a[0], a[1]);
    (r[4], r[5]) = (a[2], a[3]);
  }

  function mulByFp2(uint256[6] memory a, uint256 k0, uint256 k1) internal pure returns (uint256[6] memory r) {
    (r[0], r[1]) = Fp2.mul(a[0], a[1], k0, k1);
    (r[2], r[3]) = Fp2.mul(a[2], a[3], k0, k1);
    (r[4], r[5]) = Fp2.mul(a[4], a[5], k0, k1);
  }

  /// @dev Multiply by the sparse `b0 + b1*v`, where `b` holds the two Fp2 coefficients.
  function mul01(uint256[6] memory a, uint256[4] memory b) internal pure returns (uint256[6] memory r) {
    (uint256 t00, uint256 t01) = Fp2.mul(a[0], a[1], b[0], b[1]);
    (uint256 t10, uint256 t11) = Fp2.mul(a[2], a[3], b[2], b[3]);
    {
      // c0 = xi * ((a1 + a2) * b1 - t1) + t0
      (uint256 x0, uint256 x1) = Fp2.mul(addmod(a[2], a[4], P), addmod(a[3], a[5], P), b[2], b[3]);
      (x0, x1) = Fp2.sub(x0, x1, t10, t11);
      (x0, x1) = Fp2.mulByNonresidue(x0, x1);
      (r[0], r[1]) = Fp2.add(x0, x1, t00, t01);
    }
    {
      // c1 = (b0 + b1) * (a0 + a1) - t0 - t1
      (uint256 x0, uint256 x1) =
        Fp2.mul(addmod(b[0], b[2], P), addmod(b[1], b[3], P), addmod(a[0], a[2], P), addmod(a[1], a[3], P));
      (x0, x1) = Fp2.sub(x0, x1, t00, t01);
      (r[2], r[3]) = Fp2.sub(x0, x1, t10, t11);
    }
    {
      // c2 = (a0 + a2) * b0 - t0 + t1
      (uint256 x0, uint256 x1) = Fp2.mul(addmod(a[0], a[4], P), addmod(a[1], a[5], P), b[0], b[1]);
      (x0, x1) = Fp2.sub(x0, x1, t00, t01);
      (r[4], r[5]) = Fp2.add(x0, x1, t10, t11);
    }
  }

  /// @dev Multiply by the sparse `b1*v`.
  function mul1(uint256[6] memory a, uint256 b10, uint256 b11) internal pure returns (uint256[6] memory r) {
    (uint256 x0, uint256 x1) = Fp2.mul(a[4], a[5], b10, b11);
    (r[0], r[1]) = Fp2.mulByNonresidue(x0, x1);
    (r[2], r[3]) = Fp2.mul(a[0], a[1], b10, b11);
    (r[4], r[5]) = Fp2.mul(a[2], a[3], b10, b11);
  }

  /// @dev Raise to `P^power`, for power 1, 2 or 3.
  function frobenius(uint256[6] memory a, uint256 power) internal pure returns (uint256[6] memory r) {
    (uint256 k0, uint256 k1, uint256 m0, uint256 m1) = _frobeniusCoefficients(power);
    if (power % 2 == 1) {
      (r[0], r[1]) = Fp2.frobenius(a[0], a[1]);
      (uint256 x0, uint256 x1) = Fp2.frobenius(a[2], a[3]);
      (r[2], r[3]) = Fp2.mul(x0, x1, k0, k1);
      (x0, x1) = Fp2.frobenius(a[4], a[5]);
      (r[4], r[5]) = Fp2.mul(x0, x1, m0, m1);
    } else {
      (r[0], r[1]) = (a[0], a[1]);
      (r[2], r[3]) = Fp2.mul(a[2], a[3], k0, k1);
      (r[4], r[5]) = Fp2.mul(a[4], a[5], m0, m1);
    }
  }

  function _frobeniusCoefficients(uint256 power) private pure returns (uint256 k0, uint256 k1, uint256 m0, uint256 m1) {
    if (power == 1) return (FROB6A_1_0, FROB6A_1_1, FROB6B_1_0, FROB6B_1_1);
    if (power == 2) return (FROB6A_2_0, 0, FROB6B_2_0, 0);
    if (power == 3) return (FROB6A_3_0, FROB6A_3_1, FROB6B_3_0, FROB6B_3_1);
    revert UnsupportedFrobeniusPower();
  }
}
