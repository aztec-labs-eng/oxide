// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {NonCanonicalInput, P} from "@periphery/lib/bn254/Fp.sol";
import {HashToG1} from "@periphery/lib/bn254/HashToG1.sol";

contract HashToG1Harness {
  function mapToCurve(uint256 u) external view returns (uint256[2] memory) {
    return HashToG1.mapToCurve(u);
  }

  function hashToField(bytes memory message, bytes memory dst) external pure returns (uint256, uint256) {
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

  function test_doesNotReproduceEncodeToG1Vectors() public view {
    bytes memory dst = vm.parseJsonBytes(json, ".gnarkNuDst");
    for (uint256 i = 0; i < 5; i++) {
      string memory at = string.concat(".gnarkNu[", vm.toString(i), "]");
      uint256[2] memory p = HashToG1.hashToG1(vm.parseJsonBytes(json, string.concat(at, ".msg")), dst);
      uint256[] memory expected = _uints(string.concat(at, ".p"));
      assertTrue(p[0] != expected[0] || p[1] != expected[1], string.concat(at, " matched EncodeToG1"));
    }
  }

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
    vm.expectRevert(abi.encodeWithSelector(NonCanonicalInput.selector, P));
    harness.mapToCurve(P);
  }

  function testFuzz_mapToCurveIsOnCurve(uint256 seed) public view {
    uint256 u = seed % P;
    uint256[2] memory q = HashToG1.mapToCurve(u);
    _assertOnCurve(q);
    assertEq(q[1] % 2, u % 2, "sign");
  }

  function test_appendixAIndexVector() public view {
    bytes memory message = vm.parseJsonBytes(json, ".appendixA.message");
    assertEq(message.length, 284, "index message length");
    (uint256 u0, uint256 u1) = harness.hashToField(message, OxideConstants.DST_INDEX);
    assertEq(u0, _uint(".appendixA.u0"), "u0");
    assertEq(u1, _uint(".appendixA.u1"), "u1");
    _assertPoint(HashToG1.hashToG1(message, OxideConstants.DST_INDEX), ".appendixA.p");
  }

  function test_domainSeparationTagMatchesTheFixture() public view {
    assertEq(OxideConstants.DST_INDEX, vm.parseJsonBytes(json, ".dstIndex"), "DST_INDEX");
    assertEq(OxideConstants.DST_INDEX.length, 36, "DST_INDEX length");
  }

  function test_indexPointBindsEveryField() public view {
    uint256 count = _uint(".bindingCount");
    uint256[2] memory base = _hashIndexAt(0);
    for (uint256 i = 1; i < count; i++) {
      uint256[2] memory mutated = _hashIndexAt(i);
      string memory label = vm.parseJsonString(json, string.concat(".binding[", vm.toString(i), "].label"));
      assertTrue(mutated[0] != base[0] || mutated[1] != base[1], string.concat("P ignores ", label));
    }
  }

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
