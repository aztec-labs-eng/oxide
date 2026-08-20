// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TowerTestBase} from "./TowerTestBase.sol";
import {InverseOfZero, UnsupportedFrobeniusPower} from "@periphery/lib/bn254/Fp.sol";
import {Fp6} from "@periphery/lib/bn254/Fp6.sol";

/// @dev Exposes the internal library externally, so `expectRevert` sees a call frame to unwind.
contract Fp6Harness {
  function frobenius(uint256[6] memory a, uint256 power) external pure returns (uint256[6] memory) {
    return Fp6.frobenius(a, power);
  }

  function inv(uint256[6] memory a) external view returns (uint256[6] memory) {
    return Fp6.inv(a);
  }
}

/// @notice Property tests for Fp6 = Fp2[v] / (v^3 - xi).
contract Fp6Test is TowerTestBase {
  Fp6Harness private harness;

  function setUp() public {
    harness = new Fp6Harness();
  }

  function testFuzz_invIsTheMultiplicativeInverse(uint256 seed) public view {
    uint256[6] memory a = _fp6(seed);
    _assertFp6Eq(Fp6.mul(a, Fp6.inv(a)), _fp6One(), "a * inv(a)");
  }

  function testFuzz_invIsAnInvolution(uint256 seed) public view {
    uint256[6] memory a = _fp6(seed);
    _assertFp6Eq(Fp6.inv(Fp6.inv(a)), a, "inv(inv(a))");
  }

  function testFuzz_sqrMatchesMulBySelf(uint256 seed) public pure {
    uint256[6] memory a = _fp6(seed);
    _assertFp6Eq(Fp6.sqr(a), Fp6.mul(a, a), "sqr(a) vs a * a");
  }

  function testFuzz_subUndoesAdd(uint256 seedA, uint256 seedB) public pure {
    uint256[6] memory a = _fp6(seedA);
    uint256[6] memory b = _fp6(seedB);
    _assertFp6Eq(Fp6.sub(Fp6.add(a, b), b), a, "(a + b) - b");
  }

  function testFuzz_negIsTheAdditiveInverse(uint256 seed) public pure {
    uint256[6] memory a = _fp6(seed);
    uint256[6] memory zero;
    _assertFp6Eq(Fp6.add(a, Fp6.neg(a)), zero, "a + (-a)");
  }

  /// @dev `frobenius(_, 1)` twice is `frobenius(_, 2)`, and once more is `frobenius(_, 3)`.
  function testFuzz_frobeniusPowersCompose(uint256 seed) public pure {
    uint256[6] memory a = _fp6(seed);
    uint256[6] memory once = Fp6.frobenius(a, 1);
    _assertFp6Eq(Fp6.frobenius(once, 1), Fp6.frobenius(a, 2), "phi^2");
    _assertFp6Eq(Fp6.frobenius(Fp6.frobenius(once, 1), 1), Fp6.frobenius(a, 3), "phi^3");
  }

  /// @dev Fp6 has degree 6 over Fp, so `phi^6` is the identity and `frobenius(_, 3)` is an involution.
  function testFuzz_frobeniusPower3IsAnInvolution(uint256 seed) public pure {
    uint256[6] memory a = _fp6(seed);
    _assertFp6Eq(Fp6.frobenius(Fp6.frobenius(a, 3), 3), a, "phi^6");
  }

  function testFuzz_mulByNonresidueMatchesMulByV(uint256 seed) public pure {
    uint256[6] memory a = _fp6(seed);
    uint256[6] memory v;
    v[2] = 1;
    _assertFp6Eq(Fp6.mulByNonresidue(a), Fp6.mul(a, v), "mulByNonresidue(a) vs a * v");
  }

  function testFuzz_mulByFp2MatchesMul(uint256 seedA, uint256 seedK) public pure {
    uint256[6] memory a = _fp6(seedA);
    (uint256 k0, uint256 k1) = _fp2(seedK);
    uint256[6] memory dense;
    (dense[0], dense[1]) = (k0, k1);
    _assertFp6Eq(Fp6.mulByFp2(a, k0, k1), Fp6.mul(a, dense), "mulByFp2 vs mul");
  }

  function testFuzz_mul01MatchesMul(uint256 seedA, uint256 seedB) public pure {
    uint256[6] memory a = _fp6(seedA);
    uint256[4] memory b;
    for (uint256 i = 0; i < 4; i++) {
      b[i] = _fp(seedB, i);
    }
    uint256[6] memory dense;
    for (uint256 i = 0; i < 4; i++) {
      dense[i] = b[i];
    }
    _assertFp6Eq(Fp6.mul01(a, b), Fp6.mul(a, dense), "mul01 vs mul");
  }

  function testFuzz_mul1MatchesMul(uint256 seedA, uint256 seedB) public pure {
    uint256[6] memory a = _fp6(seedA);
    (uint256 b10, uint256 b11) = _fp2(seedB);
    uint256[6] memory dense;
    (dense[2], dense[3]) = (b10, b11);
    _assertFp6Eq(Fp6.mul1(a, b10, b11), Fp6.mul(a, dense), "mul1 vs mul");
  }

  function test_invOfZeroReverts() public {
    uint256[6] memory zero;
    vm.expectRevert(InverseOfZero.selector);
    harness.inv(zero);
  }

  function test_frobeniusRevertsOnUnsupportedPower() public {
    uint256[6] memory a = _fp6(1);
    uint256[5] memory bad = [uint256(0), 4, 5, 6, 7];
    for (uint256 i = 0; i < bad.length; i++) {
      vm.expectRevert(UnsupportedFrobeniusPower.selector);
      harness.frobenius(a, bad[i]);
    }
  }
}
