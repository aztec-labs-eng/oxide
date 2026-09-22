// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {ExpandMsgXmd, InvalidDst, OutputTooLong} from "@periphery/lib/rfc9380/ExpandMsgXmd.sol";

contract ExpandMsgXmdHarness {
  function expand(bytes memory message, bytes memory dst, uint256 lenInBytes) external pure returns (bytes memory) {
    return ExpandMsgXmd.expand(message, dst, lenInBytes);
  }
}

contract ExpandMsgXmdTest is Test {
  string private json;
  ExpandMsgXmdHarness private harness;

  function setUp() public {
    json = vm.readFile("test/fixtures/hash_to_g1_vectors.json");
    harness = new ExpandMsgXmdHarness();
  }

  function test_conformanceVectors() public view {
    uint256 count = vm.parseJsonUint(json, ".expanderCount");
    for (uint256 i = 0; i < count; i++) {
      string memory at = string.concat(".expander[", vm.toString(i), "]");
      string memory label = vm.parseJsonString(json, string.concat(at, ".label"));
      bytes memory actual = ExpandMsgXmd.expand(
        vm.parseJsonBytes(json, string.concat(at, ".msg")),
        vm.parseJsonBytes(json, string.concat(at, ".dst")),
        vm.parseJsonUint(json, string.concat(at, ".lenInBytes"))
      );
      assertEq(actual, vm.parseJsonBytes(json, string.concat(at, ".uniformBytes")), label);
    }
  }

  function test_outputLengthIsExact() public view {
    bytes memory dst = vm.parseJsonBytes(json, ".dstIndex");
    for (uint256 lenInBytes = 1; lenInBytes <= 96; lenInBytes++) {
      assertEq(ExpandMsgXmd.expand("message", dst, lenInBytes).length, lenInBytes, "wrong output length");
    }
  }

  function test_theTagSeparatesTheOutput() public pure {
    bytes memory a = ExpandMsgXmd.expand("message", "TAG-A", 96);
    bytes memory b = ExpandMsgXmd.expand("message", "TAG-B", 96);
    assertNotEq(keccak256(a), keccak256(b), "the tag does not separate the output");
  }

  function test_rejectsAnEmptyTag() public {
    vm.expectRevert(abi.encodeWithSelector(InvalidDst.selector, 0));
    harness.expand("message", "", 96);
  }

  function test_rejectsAnOverlongTag() public {
    bytes memory dst = new bytes(256);
    vm.expectRevert(abi.encodeWithSelector(InvalidDst.selector, 256));
    harness.expand("message", dst, 96);
  }

  function test_rejectsAnOverlongOutput() public {
    uint256 lenInBytes = 256 * 32;
    vm.expectRevert(abi.encodeWithSelector(OutputTooLong.selector, lenInBytes));
    harness.expand("message", "TAG", lenInBytes);
  }

  function test_acceptsTheBoundaryInputs() public pure {
    bytes memory dst = new bytes(255);
    assertEq(ExpandMsgXmd.expand("message", dst, 96).length, 96, "255-byte tag");
    assertEq(ExpandMsgXmd.expand("message", "TAG", 255 * 32).length, 255 * 32, "255-block output");
  }
}
