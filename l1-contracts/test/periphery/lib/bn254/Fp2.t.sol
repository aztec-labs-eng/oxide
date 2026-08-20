// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TowerTestBase} from "./TowerTestBase.sol";
import {InverseOfZero} from "@periphery/lib/bn254/Fp.sol";
import {Fp2} from "@periphery/lib/bn254/Fp2.sol";

/// @dev Exposes the internal library externally, so `expectRevert` sees a call frame to unwind.
contract Fp2Harness {
  function inv(uint256 a0, uint256 a1) external view returns (uint256, uint256) {
    return Fp2.inv(a0, a1);
  }
}

/// @notice Property tests for Fp2 = Fp[u] / (u^2 + 1).
contract Fp2Test is TowerTestBase {
  /// @dev The Fp6 nonresidue, `xi = 9 + u`.
  uint256 private constant XI0 = 9;
  uint256 private constant XI1 = 1;

  Fp2Harness private harness;

  function setUp() public {
    harness = new Fp2Harness();
  }

  function testFuzz_invIsTheMultiplicativeInverse(uint256 seed) public view {
    (uint256 a0, uint256 a1) = _fp2(seed);
    (uint256 i0, uint256 i1) = Fp2.inv(a0, a1);
    (uint256 r0, uint256 r1) = Fp2.mul(a0, a1, i0, i1);
    _assertFp2Eq(r0, r1, 1, 0, "a * inv(a)");
  }

  function testFuzz_invIsAnInvolution(uint256 seed) public view {
    (uint256 a0, uint256 a1) = _fp2(seed);
    (uint256 i0, uint256 i1) = Fp2.inv(a0, a1);
    (uint256 r0, uint256 r1) = Fp2.inv(i0, i1);
    _assertFp2Eq(r0, r1, a0, a1, "inv(inv(a))");
  }

  function testFuzz_sqrMatchesMulBySelf(uint256 seed) public pure {
    (uint256 a0, uint256 a1) = _fp2(seed);
    (uint256 s0, uint256 s1) = Fp2.sqr(a0, a1);
    (uint256 m0, uint256 m1) = Fp2.mul(a0, a1, a0, a1);
    _assertFp2Eq(s0, s1, m0, m1, "sqr(a) vs a * a");
  }

  function testFuzz_subUndoesAdd(uint256 seedA, uint256 seedB) public pure {
    (uint256 a0, uint256 a1) = _fp2(seedA);
    (uint256 b0, uint256 b1) = _fp2(seedB);
    (uint256 s0, uint256 s1) = Fp2.add(a0, a1, b0, b1);
    (uint256 r0, uint256 r1) = Fp2.sub(s0, s1, b0, b1);
    _assertFp2Eq(r0, r1, a0, a1, "(a + b) - b");
  }

  function testFuzz_negIsTheAdditiveInverse(uint256 seed) public pure {
    (uint256 a0, uint256 a1) = _fp2(seed);
    (uint256 n0, uint256 n1) = Fp2.neg(a0, a1);
    (uint256 r0, uint256 r1) = Fp2.add(a0, a1, n0, n1);
    _assertFp2Eq(r0, r1, 0, 0, "a + (-a)");
  }

  function testFuzz_frobeniusIsAnInvolution(uint256 seed) public pure {
    (uint256 a0, uint256 a1) = _fp2(seed);
    (uint256 f0, uint256 f1) = Fp2.frobenius(a0, a1);
    (uint256 r0, uint256 r1) = Fp2.frobenius(f0, f1);
    _assertFp2Eq(r0, r1, a0, a1, "frobenius(frobenius(a))");
  }

  function testFuzz_mulByNonresidueMatchesMulByXi(uint256 seed) public pure {
    (uint256 a0, uint256 a1) = _fp2(seed);
    (uint256 n0, uint256 n1) = Fp2.mulByNonresidue(a0, a1);
    (uint256 m0, uint256 m1) = Fp2.mul(a0, a1, XI0, XI1);
    _assertFp2Eq(n0, n1, m0, m1, "mulByNonresidue(a) vs a * xi");
  }

  function testFuzz_mulByFpMatchesMulByScalar(uint256 seed, uint256 rawK) public pure {
    (uint256 a0, uint256 a1) = _fp2(seed);
    uint256 k = _fp(rawK, 0);
    (uint256 s0, uint256 s1) = Fp2.mulByFp(a0, a1, k);
    (uint256 m0, uint256 m1) = Fp2.mul(a0, a1, k, 0);
    _assertFp2Eq(s0, s1, m0, m1, "mulByFp(a, k) vs a * (k, 0)");
  }

  /// @dev The Fp2 norm `a0^2 + a1^2` vanishes only at zero, so the base field guard covers this layer.
  function test_invOfZeroReverts() public {
    vm.expectRevert(InverseOfZero.selector);
    harness.inv(0, 0);
  }
}
