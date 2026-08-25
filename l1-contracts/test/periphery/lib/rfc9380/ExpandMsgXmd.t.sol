// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {ExpandMsgXmd, InvalidDst, OutputTooLong} from "@periphery/lib/rfc9380/ExpandMsgXmd.sol";

/**
 * @notice Tests the RFC 9380 expander against the Appendix K.1 conformance set.
 *
 * The vectors come from `yarn-project/resolver-lib/src/hash_to_g1.test.ts`. Regenerate them with
 * `OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/resolver-lib test hash_to_g1`.
 */
/// @dev Exposes the internal library externally, so `expectRevert` sees a call frame to unwind.
contract ExpandMsgXmdHarness {
  function expand(bytes memory message, bytes memory dst, uint256 lenInBytes) external view returns (bytes memory) {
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

  /// @dev The first ten cases are the RFC set; the rest use output lengths the RFC set never reaches.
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

  /// @dev A partial final block must be truncated, not padded, and must not overrun the output buffer.
  function test_outputLengthIsExact() public view {
    bytes memory dst = vm.parseJsonBytes(json, ".dstIndex");
    for (uint256 lenInBytes = 1; lenInBytes <= 96; lenInBytes++) {
      assertEq(ExpandMsgXmd.expand("message", dst, lenInBytes).length, lenInBytes, "wrong output length");
    }
  }

  /// @dev The tag is part of the preimage, so two tags must never give the same bytes.
  function test_theTagSeparatesTheOutput() public view {
    bytes memory a = ExpandMsgXmd.expand("message", "TAG-A", 96);
    bytes memory b = ExpandMsgXmd.expand("message", "TAG-B", 96);
    assertNotEq(keccak256(a), keccak256(b), "the tag does not separate the output");
  }

  function test_rejectsAnEmptyTag() public {
    vm.expectRevert(abi.encodeWithSelector(InvalidDst.selector, 0));
    harness.expand("message", "", 96);
  }

  /**
   * @notice RFC 9380 hashes a tag longer than 255 bytes. gnark-crypto rejects it, and this follows gnark.
   * @dev Every SIPA tag is far below the bound, so the two behaviours never diverge in production.
   */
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

  /// @dev A 255-byte tag and a 255-block output are the largest inputs the library accepts.
  function test_acceptsTheBoundaryInputs() public view {
    bytes memory dst = new bytes(255);
    assertEq(ExpandMsgXmd.expand("message", dst, 96).length, 96, "255-byte tag");
    assertEq(ExpandMsgXmd.expand("message", "TAG", 255 * 32).length, 255 * 32, "255-block output");
  }
}
