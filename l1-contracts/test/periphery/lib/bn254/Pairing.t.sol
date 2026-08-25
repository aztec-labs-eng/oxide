// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {P} from "@periphery/lib/bn254/Fp.sol";
import {Fp12} from "@periphery/lib/bn254/Fp12.sol";
import {Fp2} from "@periphery/lib/bn254/Fp2.sol";
import {Fp6} from "@periphery/lib/bn254/Fp6.sol";
import {Pairing} from "@periphery/lib/bn254/Pairing.sol";

/**
 * @notice Tests the BN254 tower and pairing against vectors that noble-curves produced.
 *
 * The vectors come from `yarn-project/resolver-lib/src/bn254.test.ts`. Regenerate them with
 * `OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/resolver-lib test bn254`.
 */
/// @dev Exposes the internal library externally, so `expectRevert` sees a call frame to unwind.
contract PairingHarness {
  function requireG2InSubgroup(uint256[4] memory q) external pure {
    Pairing.requireG2InSubgroup(q);
  }
}

contract PairingTest is Test {
  string private json;
  PairingHarness private harness;

  function setUp() public {
    json = vm.readFile("test/fixtures/bn254_vectors.json");
    harness = new PairingHarness();
  }

  // ---------------------------------------------------------------------------------------------------------
  // Fp2
  // ---------------------------------------------------------------------------------------------------------

  function test_fp2Mul() public view {
    uint256[] memory a = _read(".fp2.a");
    uint256[] memory b = _read(".fp2.b");
    (uint256 r0, uint256 r1) = Fp2.mul(a[0], a[1], b[0], b[1]);
    _assertFp2(".fp2.mul", r0, r1);
  }

  function test_fp2Sqr() public view {
    uint256[] memory a = _read(".fp2.a");
    (uint256 r0, uint256 r1) = Fp2.sqr(a[0], a[1]);
    _assertFp2(".fp2.sqr", r0, r1);
  }

  function test_fp2Inv() public view {
    uint256[] memory a = _read(".fp2.a");
    (uint256 r0, uint256 r1) = Fp2.inv(a[0], a[1]);
    _assertFp2(".fp2.inv", r0, r1);
  }

  function test_fp2Neg() public view {
    uint256[] memory a = _read(".fp2.a");
    (uint256 r0, uint256 r1) = Fp2.neg(a[0], a[1]);
    _assertFp2(".fp2.neg", r0, r1);
  }

  function test_fp2Frobenius() public view {
    uint256[] memory a = _read(".fp2.a");
    (uint256 r0, uint256 r1) = Fp2.frobenius(a[0], a[1]);
    _assertFp2(".fp2.frobenius1", r0, r1);
  }

  function test_fp2MulByNonresidue() public view {
    uint256[] memory a = _read(".fp2.a");
    (uint256 r0, uint256 r1) = Fp2.mulByNonresidue(a[0], a[1]);
    _assertFp2(".fp2.mulByNonresidue", r0, r1);
  }

  // ---------------------------------------------------------------------------------------------------------
  // Fp6
  // ---------------------------------------------------------------------------------------------------------

  function test_fp6Mul() public view {
    _assertFp6(".fp6.mul", Fp6.mul(_read6(".fp6.a"), _read6(".fp6.b")));
  }

  function test_fp6Sqr() public view {
    _assertFp6(".fp6.sqr", Fp6.sqr(_read6(".fp6.a")));
  }

  function test_fp6Inv() public view {
    _assertFp6(".fp6.inv", Fp6.inv(_read6(".fp6.a")));
  }

  function test_fp6MulByNonresidue() public view {
    _assertFp6(".fp6.mulByNonresidue", Fp6.mulByNonresidue(_read6(".fp6.a")));
  }

  function test_fp6Frobenius1() public view {
    _assertFp6(".fp6.frobenius1", Fp6.frobenius(_read6(".fp6.a"), 1));
  }

  function test_fp6Frobenius2() public view {
    _assertFp6(".fp6.frobenius2", Fp6.frobenius(_read6(".fp6.a"), 2));
  }

  function test_fp6Mul01() public view {
    uint256[2] memory b0 = _read2(".fp6.sparseB0");
    uint256[2] memory b1 = _read2(".fp6.sparseB1");
    _assertFp6(".fp6.mul01", Fp6.mul01(_read6(".fp6.a"), [b0[0], b0[1], b1[0], b1[1]]));
  }

  function test_fp6Mul1() public view {
    uint256[] memory b1 = _read(".fp6.sparseB1");
    _assertFp6(".fp6.mul1", Fp6.mul1(_read6(".fp6.a"), b1[0], b1[1]));
  }

  // ---------------------------------------------------------------------------------------------------------
  // Fp12
  // ---------------------------------------------------------------------------------------------------------

  function test_fp12Mul() public view {
    _assertFp12(".fp12.mul", Fp12.mul(_read12(".fp12.a"), _read12(".fp12.b")));
  }

  function test_fp12Sqr() public view {
    _assertFp12(".fp12.sqr", Fp12.sqr(_read12(".fp12.a")));
  }

  function test_fp12Inv() public view {
    _assertFp12(".fp12.inv", Fp12.inv(_read12(".fp12.a")));
  }

  function test_fp12Conjugate() public view {
    _assertFp12(".fp12.conjugate", Fp12.conjugate(_read12(".fp12.a")));
  }

  function test_fp12Frobenius() public view {
    uint256[12] memory a = _read12(".fp12.a");
    _assertFp12(".fp12.frobenius1", Fp12.frobenius(a, 1));
    _assertFp12(".fp12.frobenius2", Fp12.frobenius(a, 2));
    _assertFp12(".fp12.frobenius3", Fp12.frobenius(a, 3));
    _assertFp12(".fp12.frobenius6", Fp12.frobenius(a, 6));
  }

  function test_fp12Mul034() public view {
    uint256[2] memory o0 = _read2(".fp12.sparseB0");
    uint256[2] memory o3 = _read2(".fp12.sparseB3");
    uint256[2] memory o4 = _read2(".fp12.sparseB4");
    uint256[6] memory l = [o0[0], o0[1], o3[0], o3[1], o4[0], o4[1]];
    _assertFp12(".fp12.mul034", Fp12.mul034(_read12(".fp12.a"), l));
  }

  function test_fp12CyclotomicSquare() public view {
    _assertFp12(".fp12.cyclotomicSqr", Fp12.cyclotomicSquare(_read12(".fp12.cyclotomic")));
  }

  // ---------------------------------------------------------------------------------------------------------
  // Pairing
  // ---------------------------------------------------------------------------------------------------------

  function test_pairingMatchesVectors() public view {
    uint256 count = _pairingCount();
    for (uint256 i = 0; i < count; i++) {
      uint256[2] memory p = _read2(_key(i, "g1"));
      uint256[4] memory q = _read4(_key(i, "g2"));
      _assertFp12(_key(i, "full"), Pairing.pairing(p, q));
    }
  }

  /// @dev `ser_gt` emits the imaginary limb of each Fp2 first, while the Fp12 buffer holds the real limb first.
  function test_serializePutsTheImaginaryLimbOfEachFp2First() public view {
    uint256[12] memory s = _read12(_key(0, "full"));
    bytes memory got = Pairing.serialize(s);
    assertEq(got.length, 384, "ser length");
    for (uint256 i = 0; i < 12; i += 2) {
      assertEq(_word(got, i), s[i + 1], "imaginary limb first");
      assertEq(_word(got, i + 1), s[i], "real limb second");
    }
  }

  function test_serializeMatchesVectors() public view {
    uint256 count = _pairingCount();
    for (uint256 i = 0; i < count; i++) {
      uint256[2] memory p = _read2(_key(i, "g1"));
      uint256[4] memory q = _read4(_key(i, "g2"));
      bytes memory got = Pairing.pairingSerialized(p, q);
      assertEq(got.length, 384, "ser length");
      assertEq(got, vm.parseJsonBytes(json, _key(i, "ser")), string.concat("ser ", vm.toString(i)));
    }
  }

  function test_millerLoopMatchesVectors() public view {
    for (uint256 i = 0; i < _pairingCount(); i++) {
      uint256[12] memory got = Pairing.millerLoop(_read2(_key(i, "g1")), _read4(_key(i, "g2")));
      _assertFp12(_key(i, "miller"), got);
    }
  }

  function test_finalExponentiateMatchesVectors() public view {
    _assertFp12(".fp12.finalExponentiate", Pairing.finalExponentiate(_read12(".fp12.a")));
  }

  /// @dev `e([a]g1, [b]g2)` depends only on `a*b`, so the three entries must share one scalar product. Reading
  /// `scalars` keeps that tie to the fixture explicit instead of hiding it in the indices.
  function test_pairingIsBilinear() public view {
    uint256 product = _scalarProduct(1);
    assertEq(_scalarProduct(5), product, "fixture 5 has a different scalar product");
    assertEq(_scalarProduct(6), product, "fixture 6 has a different scalar product");

    uint256[12] memory a = Pairing.pairing(_read2(_key(1, "g1")), _read4(_key(1, "g2")));
    uint256[12] memory b = Pairing.pairing(_read2(_key(5, "g1")), _read4(_key(5, "g2")));
    uint256[12] memory c = Pairing.pairing(_read2(_key(6, "g1")), _read4(_key(6, "g2")));
    for (uint256 j = 0; j < 12; j++) {
      assertEq(a[j], b[j], "pairings with equal scalar products disagree");
      assertEq(a[j], c[j], "pairings with equal scalar products disagree");
    }
  }

  function test_pairingRejectsOffCurveG1() public {
    uint256[2] memory p = [uint256(1), uint256(3)];
    uint256[4] memory q = _read4(_key(0, "g2"));
    vm.expectRevert(Pairing.InvalidG1Point.selector);
    Pairing.pairing(p, q);
  }

  function test_pairingRejectsInfinityG1() public {
    uint256[2] memory p = [uint256(0), uint256(0)];
    uint256[4] memory q = _read4(_key(0, "g2"));
    vm.expectRevert(Pairing.InvalidG1Point.selector);
    Pairing.pairing(p, q);
  }

  function test_pairingRejectsOffCurveG2() public {
    uint256[2] memory p = _read2(_key(0, "g1"));
    uint256[4] memory q = _read4(_key(0, "g2"));
    q[0] = addmod(q[0], 1, P);
    vm.expectRevert(Pairing.InvalidG2Point.selector);
    Pairing.pairing(p, q);
  }

  function test_pairingRejectsInfinityG2() public {
    uint256[2] memory p = _read2(_key(0, "g1"));
    uint256[4] memory q;
    vm.expectRevert(Pairing.InvalidG2Point.selector);
    Pairing.pairing(p, q);
  }

  function test_pairingRejectsUnreducedG1Coordinate() public {
    uint256[2] memory p = _read2(_key(0, "g1"));
    uint256[4] memory q = _read4(_key(0, "g2"));
    p[0] += P;
    vm.expectRevert(Pairing.InvalidG1Point.selector);
    Pairing.pairing(p, q);
  }

  function test_pairingRejectsUnreducedG2Coordinate() public {
    uint256[2] memory p = _read2(_key(0, "g1"));
    uint256[4] memory q = _read4(_key(0, "g2"));
    q[3] += P;
    vm.expectRevert(Pairing.InvalidG2Point.selector);
    Pairing.pairing(p, q);
  }

  // ---------------------------------------------------------------------------------------------------------
  // G2 subgroup
  // ---------------------------------------------------------------------------------------------------------

  /// @dev On the twist curve, so `requireG2` accepts it, but of composite order.
  uint256 private constant OFF_SUBGROUP_X0 = 2;
  uint256 private constant OFF_SUBGROUP_X1 = 1;
  uint256 private constant OFF_SUBGROUP_Y0 = 0x101f7278419308b95099eca02dcee0c5381f4d26d1d62313f057167f064101ce;
  uint256 private constant OFF_SUBGROUP_Y1 = 0x2b76c179599bb92a963dac85546a005a777f7c13f6a7b75d5918b6b5808f5fde;

  function test_requireG2InSubgroupAcceptsEveryFixturePoint() public view {
    for (uint256 i = 0; i < _pairingCount(); i++) {
      Pairing.requireG2InSubgroup(_read4(_key(i, "g2")));
    }
  }

  function test_requireG2InSubgroupRejectsAnOffSubgroupPoint() public {
    uint256[4] memory q = [OFF_SUBGROUP_X0, OFF_SUBGROUP_X1, OFF_SUBGROUP_Y0, OFF_SUBGROUP_Y1];
    Pairing.requireG2(q);
    vm.expectRevert(Pairing.G2PointOutsideSubgroup.selector);
    harness.requireG2InSubgroup(q);
  }

  function test_requireG2InSubgroupRejectsAnOffCurvePoint() public {
    uint256[4] memory q = _read4(_key(0, "g2"));
    q[0] = addmod(q[0], 1, P);
    vm.expectRevert(Pairing.InvalidG2Point.selector);
    harness.requireG2InSubgroup(q);
  }

  // ---------------------------------------------------------------------------------------------------------
  // Fixture helpers
  // ---------------------------------------------------------------------------------------------------------

  function _key(uint256 i, string memory field) private pure returns (string memory) {
    return string.concat(".pairings[", vm.toString(i), "].", field);
  }

  /// @dev `a * b` for the fixture entry, where `g1 = [a]G1` and `g2 = [b]G2`.
  function _scalarProduct(uint256 i) private view returns (uint256) {
    uint256[] memory s = _read(_key(i, "scalars"));
    require(s.length == 2, "expected 2 scalars");
    return s[0] * s[1];
  }

  function _pairingCount() private view returns (uint256) {
    return vm.parseJsonUint(json, ".pairingCount");
  }

  /// @dev The 32-byte word at index `i` of `b`.
  function _word(bytes memory b, uint256 i) private pure returns (uint256 out) {
    assembly ("memory-safe") {
      out := mload(add(add(b, 32), mul(i, 32)))
    }
  }

  function _read(string memory key) private view returns (uint256[] memory out) {
    bytes32[] memory raw = vm.parseJsonBytes32Array(json, key);
    out = new uint256[](raw.length);
    for (uint256 i = 0; i < raw.length; i++) {
      out[i] = uint256(raw[i]);
    }
  }

  function _read2(string memory key) private view returns (uint256[2] memory out) {
    uint256[] memory raw = _read(key);
    require(raw.length == 2, "expected 2 limbs");
    (out[0], out[1]) = (raw[0], raw[1]);
  }

  function _read4(string memory key) private view returns (uint256[4] memory out) {
    uint256[] memory raw = _read(key);
    require(raw.length == 4, "expected 4 limbs");
    for (uint256 i = 0; i < 4; i++) {
      out[i] = raw[i];
    }
  }

  function _read6(string memory key) private view returns (uint256[6] memory out) {
    uint256[] memory raw = _read(key);
    require(raw.length == 6, "expected 6 limbs");
    for (uint256 i = 0; i < 6; i++) {
      out[i] = raw[i];
    }
  }

  function _read12(string memory key) private view returns (uint256[12] memory out) {
    uint256[] memory raw = _read(key);
    require(raw.length == 12, "expected 12 limbs");
    for (uint256 i = 0; i < 12; i++) {
      out[i] = raw[i];
    }
  }

  function _assertFp2(string memory key, uint256 r0, uint256 r1) private view {
    uint256[] memory want = _read(key);
    assertEq(r0, want[0], string.concat(key, " c0"));
    assertEq(r1, want[1], string.concat(key, " c1"));
  }

  function _assertFp6(string memory key, uint256[6] memory got) private view {
    uint256[] memory want = _read(key);
    for (uint256 i = 0; i < 6; i++) {
      assertEq(got[i], want[i], string.concat(key, " limb ", vm.toString(i)));
    }
  }

  function _assertFp12(string memory key, uint256[12] memory got) private view {
    uint256[] memory want = _read(key);
    for (uint256 i = 0; i < 12; i++) {
      assertEq(got[i], want[i], string.concat(key, " limb ", vm.toString(i)));
    }
  }
}
