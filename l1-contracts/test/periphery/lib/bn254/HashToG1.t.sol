// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {P} from "@periphery/lib/bn254/Fp.sol";
import {HashToG1, NonCanonicalFieldElement} from "@periphery/lib/bn254/HashToG1.sol";

/**
 * @notice Tests hash-to-curve against the published gnark-crypto vectors and against the TypeScript reference.
 *
 * The vectors come from `yarn-project/resolver-lib/src/hash_to_g1.test.ts`. Regenerate them with
 * `OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/resolver-lib test hash_to_g1`.
 */
/// @dev Exposes the internal library externally, so `expectRevert` sees a call frame to unwind.
contract HashToG1Harness {
  function mapToCurve(uint256 u) external view returns (uint256[2] memory) {
    return HashToG1.mapToCurve(u);
  }

  function hashToField(bytes memory message, bytes memory dst) external view returns (uint256, uint256) {
    return HashToG1.hashToField(message, dst);
  }
}

contract HashToG1Test is Test {
  string private json;
  HashToG1Harness private harness;

  function setUp() public {
    json = vm.readFile("test/fixtures/hash_to_g1_vectors.json");
    harness = new HashToG1Harness();
  }

  // ---------------------------------------------------------------------------------------------------------
  // The normative gnark-crypto vectors
  // ---------------------------------------------------------------------------------------------------------

  /// @dev Each case pins `u[0]`, `u[1]`, `Q0`, `Q1` and `P`, so a divergence names the stage that broke.
  function test_gnarkHashToG1Vectors() public view {
    bytes memory dst = vm.parseJsonBytes(json, ".gnarkRoDst");
    for (uint256 i = 0; i < 5; i++) {
      string memory at = string.concat(".gnarkRo[", vm.toString(i), "]");
      bytes memory message = vm.parseJsonBytes(json, string.concat(at, ".msg"));

      (uint256 u0, uint256 u1) = harness.hashToField(message, dst);
      assertEq(u0, _uint(string.concat(at, ".u0")), string.concat(at, " u0"));
      assertEq(u1, _uint(string.concat(at, ".u1")), string.concat(at, " u1"));

      _assertPoint(HashToG1.mapToCurve(u0), string.concat(at, ".q0"));
      _assertPoint(HashToG1.mapToCurve(u1), string.concat(at, ".q1"));
      _assertPoint(HashToG1.hashToG1(message, dst), string.concat(at, ".p"));
    }
  }

  /// @dev `EncodeToG1` is not a random oracle, and the specification forbids it. Its outputs must not appear.
  function test_doesNotReproduceEncodeToG1Vectors() public view {
    bytes memory dst = vm.parseJsonBytes(json, ".gnarkNuDst");
    for (uint256 i = 0; i < 5; i++) {
      string memory at = string.concat(".gnarkNu[", vm.toString(i), "]");
      uint256[2] memory p = HashToG1.hashToG1(vm.parseJsonBytes(json, string.concat(at, ".msg")), dst);
      uint256[] memory expected = _uints(string.concat(at, ".p"));
      assertTrue(p[0] != expected[0] || p[1] != expected[1], string.concat(at, " matched EncodeToG1"));
    }
  }

  // ---------------------------------------------------------------------------------------------------------
  // The map
  // ---------------------------------------------------------------------------------------------------------

  /// @dev Covers all three candidate branches, both signs, and the two inputs that send `inv0` to zero.
  function test_mapToCurveVectors() public view {
    uint256 count = _uint(".mapCount");
    uint256 branches;
    for (uint256 i = 0; i < count; i++) {
      string memory at = string.concat(".mapCases[", vm.toString(i), "]");
      uint256 u = _uint(string.concat(at, ".u"));
      uint256[2] memory q = HashToG1.mapToCurve(u);
      _assertPoint(q, string.concat(at, ".q"));
      assertEq(q[1] % 2, u % 2, string.concat(at, " sign"));
      branches |= 1 << _uint(string.concat(at, ".branch"));
    }
    assertEq(branches, 7, "the vectors do not cover all three candidate branches");
  }

  function test_mapToCurveRejectsNonCanonicalInput() public {
    vm.expectRevert(abi.encodeWithSelector(NonCanonicalFieldElement.selector, P));
    harness.mapToCurve(P);
  }

  /// @dev The output is on the curve for every input, which is the property the whole construction exists to give.
  function testFuzz_mapToCurveIsOnCurve(uint256 seed) public view {
    uint256 u = seed % P;
    uint256[2] memory q = HashToG1.mapToCurve(u);
    _assertOnCurve(q);
    assertEq(q[1] % 2, u % 2, "sign");
  }

  // ---------------------------------------------------------------------------------------------------------
  // The SIPA resolution index
  // ---------------------------------------------------------------------------------------------------------

  /// @dev The Appendix A conformance inputs, which the design document supplies only as DLEQ values.
  function test_appendixAIndexVector() public view {
    bytes memory message = vm.parseJsonBytes(json, ".appendixA.message");
    assertEq(message.length, 284, "index message length");
    (uint256 u0, uint256 u1) = harness.hashToField(message, OxideConstants.DST_INDEX);
    assertEq(u0, _uint(".appendixA.u0"), "u0");
    assertEq(u1, _uint(".appendixA.u1"), "u1");
    _assertPoint(HashToG1.hashToG1(message, OxideConstants.DST_INDEX), ".appendixA.p");
  }

  /// @dev The tag is shared with TypeScript through the generated constants, so a divergence cannot be silent.
  function test_domainSeparationTagMatchesTheFixture() public view {
    assertEq(OxideConstants.DST_INDEX, vm.parseJsonBytes(json, ".dstIndex"), "DST_INDEX");
    assertEq(OxideConstants.DST_INDEX.length, 36, "DST_INDEX length");
  }

  /**
   * @notice Pitfall 1 of the specification: `P` must bind the recipient key, not only the index.
   * @dev If it did not, one user's response would yield every user's pairing secret at the same index.
   */
  function test_indexPointBindsEveryField() public view {
    uint256 count = _uint(".bindingCount");
    uint256[2] memory base = _hashIndexAt(0);
    for (uint256 i = 1; i < count; i++) {
      uint256[2] memory mutated = _hashIndexAt(i);
      string memory label = vm.parseJsonString(json, string.concat(".binding[", vm.toString(i), "].label"));
      assertTrue(mutated[0] != base[0] || mutated[1] != base[1], string.concat("P ignores ", label));
    }
  }

  /// @dev The differential set is the only check on inputs nobody wrote down by hand.
  function test_matchesTheTypeScriptReference() public view {
    uint256 count = _uint(".differentialCount");
    for (uint256 i = 0; i < count; i++) {
      string memory at = string.concat(".differential[", vm.toString(i), "]");
      bytes memory message = vm.parseJsonBytes(json, string.concat(at, ".message"));
      (uint256 u0, uint256 u1) = harness.hashToField(message, OxideConstants.DST_INDEX);
      assertEq(u0, _uint(string.concat(at, ".u0")), string.concat(at, " u0"));
      assertEq(u1, _uint(string.concat(at, ".u1")), string.concat(at, " u1"));
      _assertPoint(HashToG1.hashToG1(message, OxideConstants.DST_INDEX), string.concat(at, ".p"));
    }
  }

  // ---------------------------------------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------------------------------------

  function _hashIndexAt(uint256 i) private view returns (uint256[2] memory) {
    string memory at = string.concat(".binding[", vm.toString(i), "].message");
    return HashToG1.hashToG1(vm.parseJsonBytes(json, at), OxideConstants.DST_INDEX);
  }

  function _assertPoint(uint256[2] memory actual, string memory at) private view {
    uint256[] memory expected = _uints(at);
    assertEq(actual[0], expected[0], string.concat(at, " x"));
    assertEq(actual[1], expected[1], string.concat(at, " y"));
    _assertOnCurve(actual);
  }

  function _assertOnCurve(uint256[2] memory q) private pure {
    assertLt(q[0], P, "x out of field");
    assertLt(q[1], P, "y out of field");
    assertEq(mulmod(q[1], q[1], P), addmod(mulmod(q[0], mulmod(q[0], q[0], P), P), 3, P), "not on curve");
  }

  function _uint(string memory at) private view returns (uint256) {
    return vm.parseJsonUint(json, at);
  }

  function _uints(string memory at) private view returns (uint256[] memory) {
    return vm.parseJsonUintArray(json, at);
  }
}
