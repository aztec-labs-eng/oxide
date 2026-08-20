// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TowerTestBase} from "./TowerTestBase.sol";
import {InverseOfZero, UnsupportedFrobeniusPower} from "@periphery/lib/bn254/Fp.sol";
import {Fp12} from "@periphery/lib/bn254/Fp12.sol";

/// @dev Exposes the internal library externally, so `expectRevert` sees a call frame to unwind.
contract Fp12Harness {
  function frobenius(uint256[12] memory a, uint256 power) external pure returns (uint256[12] memory) {
    return Fp12.frobenius(a, power);
  }

  function inv(uint256[12] memory a) external view returns (uint256[12] memory) {
    return Fp12.inv(a);
  }
}

/// @notice Property tests for Fp12 = Fp6[w] / (w^2 - v).
contract Fp12Test is TowerTestBase {
  Fp12Harness private harness;

  function setUp() public {
    harness = new Fp12Harness();
  }

  function testFuzz_invIsTheMultiplicativeInverse(uint256 seed) public view {
    uint256[12] memory a = _fp12(seed);
    _assertFp12Eq(Fp12.mul(a, Fp12.inv(a)), Fp12.one(), "a * inv(a)");
  }

  function testFuzz_invIsAnInvolution(uint256 seed) public view {
    uint256[12] memory a = _fp12(seed);
    _assertFp12Eq(Fp12.inv(Fp12.inv(a)), a, "inv(inv(a))");
  }

  function testFuzz_sqrMatchesMulBySelf(uint256 seed) public pure {
    uint256[12] memory a = _fp12(seed);
    _assertFp12Eq(Fp12.sqr(a), Fp12.mul(a, a), "sqr(a) vs a * a");
  }

  function testFuzz_conjugateIsAnInvolution(uint256 seed) public pure {
    uint256[12] memory a = _fp12(seed);
    _assertFp12Eq(Fp12.conjugate(Fp12.conjugate(a)), a, "conjugate(conjugate(a))");
  }

  function testFuzz_frobeniusPower6IsConjugation(uint256 seed) public pure {
    uint256[12] memory a = _fp12(seed);
    _assertFp12Eq(Fp12.frobenius(a, 6), Fp12.conjugate(a), "phi^6 vs conjugate");
  }

  /// @dev Both sides are `a^(P^4)`, which ties the coefficients for powers 1, 2 and 3 together.
  function testFuzz_frobeniusPowersCompose(uint256 seed) public pure {
    uint256[12] memory a = _fp12(seed);
    uint256[12] memory viaTwo = Fp12.frobenius(Fp12.frobenius(a, 2), 2);
    uint256[12] memory viaOneThree = Fp12.frobenius(Fp12.frobenius(a, 1), 3);
    _assertFp12Eq(viaTwo, viaOneThree, "phi^2 . phi^2 vs phi^3 . phi^1");
  }

  /// @dev `mul034` multiplies by the sparse `l0 + l1*w + l2*v*w`, so the dense form fills limbs 0, 1, 6..9.
  function testFuzz_mul034MatchesMul(uint256 seedA, uint256 seedL) public pure {
    uint256[12] memory a = _fp12(seedA);
    uint256[6] memory l;
    for (uint256 i = 0; i < 6; i++) {
      l[i] = _fp(seedL, i);
    }
    uint256[12] memory dense;
    (dense[0], dense[1]) = (l[0], l[1]);
    (dense[6], dense[7]) = (l[2], l[3]);
    (dense[8], dense[9]) = (l[4], l[5]);
    _assertFp12Eq(Fp12.mul034(a, l), Fp12.mul(a, dense), "mul034 vs mul");
  }

  /// @dev `cyclotomicSquare` is only valid inside the cyclotomic subgroup, so the input is mapped there first
  /// by the easy part of the final exponentiation, exactly as `Pairing` does.
  function testFuzz_cyclotomicSquareMatchesSqrInTheSubgroup(uint256 seed) public view {
    uint256[12] memory z = _cyclotomic(seed);
    _assertFp12Eq(Fp12.cyclotomicSquare(z), Fp12.sqr(z), "cyclotomicSquare(z) vs sqr(z)");
  }

  /// @dev Outside the subgroup the two disagree, which is what makes the guard above load bearing.
  function test_cyclotomicSquareDiffersFromSqrOutsideTheSubgroup() public pure {
    uint256[12] memory a = _fp12(1);
    uint256[12] memory fast = Fp12.cyclotomicSquare(a);
    uint256[12] memory slow = Fp12.sqr(a);
    bool same = true;
    for (uint256 i = 0; i < 12; i++) {
      if (fast[i] != slow[i]) same = false;
    }
    assertFalse(same, "a random element is not in the cyclotomic subgroup");
  }

  function test_invOfZeroReverts() public {
    uint256[12] memory zero;
    vm.expectRevert(InverseOfZero.selector);
    harness.inv(zero);
  }

  function test_frobeniusRevertsOnUnsupportedPower() public {
    uint256[12] memory a = _fp12(1);
    uint256[4] memory bad = [uint256(0), 4, 5, 7];
    for (uint256 i = 0; i < bad.length; i++) {
      vm.expectRevert(UnsupportedFrobeniusPower.selector);
      harness.frobenius(a, bad[i]);
    }
  }

  /// @dev `s = conjugate(a) / a` raised to `P^2 + 1` lands in the cyclotomic subgroup.
  function _cyclotomic(uint256 seed) private view returns (uint256[12] memory) {
    uint256[12] memory a = _fp12(seed);
    uint256[12] memory s = Fp12.mul(Fp12.conjugate(a), Fp12.inv(a));
    return Fp12.mul(Fp12.frobenius(s, 2), s);
  }
}
