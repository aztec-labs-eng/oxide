// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {Secp256k1} from "@core/lib/Secp256k1.sol";

/// Coverage for the shared on-curve predicate, independent of its two callers (TEE registration and
/// the AccountRegistry public-key gate).
contract Secp256k1Test is Test {
  uint256 internal constant G_X = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798;
  uint256 internal constant G_Y = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8;

  function test_isOnCurve_acceptsGenerator() public pure {
    assertTrue(Secp256k1.isOnCurve(G_X, G_Y));
  }

  function test_isOnCurve_rejectsNonCanonicalCoordinates() public pure {
    assertFalse(Secp256k1.isOnCurve(Secp256k1.P, G_Y));
    assertFalse(Secp256k1.isOnCurve(G_X, Secp256k1.P));
    assertFalse(Secp256k1.isOnCurve(type(uint256).max, type(uint256).max));
  }

  /// The all-zero pair needs `y^2 == 7`; 7 is a quadratic non-residue mod P, so the curve equation
  /// rejects it without a dedicated zero gate. Same reason no valid point has `x == 0`.
  function test_isOnCurve_rejectsZeroPoint() public pure {
    assertFalse(Secp256k1.isOnCurve(0, 0));
  }

  function test_isOnCurve_rejectsOffCurvePoint() public pure {
    assertFalse(Secp256k1.isOnCurve(G_X ^ 1, G_Y));
    assertFalse(Secp256k1.isOnCurve(G_X, G_Y ^ 1));
  }

  /// `(x, -y)` is the negation of a curve point, so it must stay on the curve.
  function test_isOnCurve_acceptsNegatedGenerator() public pure {
    assertTrue(Secp256k1.isOnCurve(G_X, Secp256k1.P - G_Y));
  }

  function test_constantsMatchCurveParameters() public pure {
    assertEq(Secp256k1.P, 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f);
    assertEq(Secp256k1.N, 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141);
  }
}
