// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {P} from "@periphery/lib/bn254/Fp.sol";
import {Pairing} from "@periphery/lib/bn254/Pairing.sol";

/**
 * @notice Records what the `0x08` pairing precompile does with a G2 point outside the order-R subgroup.
 *
 * The signup path plans to lean on this precompile for the `e(A1, g2) == e(g1, A2)` check. That check is
 * only sound if the precompile also rejects a B2 that sits on the twist curve but outside the subgroup.
 * The twist has a large cofactor, so an on-curve check alone does not imply subgroup membership.
 *
 * The point below was produced by noble-curves: x = 2 + u, y solved from the twist equation, and
 * [R]P verified to be something other than the point at infinity.
 *
 * EIP-197 orders each Fp2 coordinate with the imaginary part first, so the encoding is (x1, x0, y1, y0).
 */
contract PrecompileTest is Test {
  uint256 private constant OFF_SUBGROUP_X0 = 0x0000000000000000000000000000000000000000000000000000000000000002;
  uint256 private constant OFF_SUBGROUP_X1 = 0x0000000000000000000000000000000000000000000000000000000000000001;
  uint256 private constant OFF_SUBGROUP_Y0 = 0x101f7278419308b95099eca02dcee0c5381f4d26d1d62313f057167f064101ce;
  uint256 private constant OFF_SUBGROUP_Y1 = 0x2b76c179599bb92a963dac85546a005a777f7c13f6a7b75d5918b6b5808f5fde;

  /// @dev The G2 generator, in EIP-197 order.
  uint256 private constant G2_X1 = 0x198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c2;
  uint256 private constant G2_X0 = 0x1800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed;
  uint256 private constant G2_Y1 = 0x090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975b;
  uint256 private constant G2_Y0 = 0x12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daa;

  function _pair(uint256[6] memory input) private view returns (bool ok, uint256 result) {
    assembly ("memory-safe") {
      let out := mload(0x40)
      ok := staticcall(gas(), 0x08, input, 0xc0, out, 0x20)
      result := mload(out)
    }
  }

  /// @dev The library's own on-curve check passes this point, which is exactly why the question matters.
  function test_offSubgroupPointIsOnTheTwistCurve() public pure {
    Pairing.requireG2([OFF_SUBGROUP_X0, OFF_SUBGROUP_X1, OFF_SUBGROUP_Y0, OFF_SUBGROUP_Y1]);
  }

  /// @dev Baseline: the generator pair is accepted, so a failure below is about the point, not the encoding.
  function test_precompileAcceptsTheGenerators() public view {
    (bool ok,) = _pair([uint256(1), uint256(2), G2_X1, G2_X0, G2_Y1, G2_Y0]);
    assertTrue(ok, "precompile rejected the generators");
  }

  /// @dev Baseline: a point off the twist curve is rejected, so the probe can tell rejection from acceptance.
  function test_precompileRejectsOffCurveG2() public view {
    (bool ok,) = _pair([uint256(1), uint256(2), G2_X1, G2_X0, G2_Y1, addmod(G2_Y0, 1, P)]);
    assertFalse(ok, "precompile accepted a point off the twist curve");
  }

  /// @dev The finding PR 5 depends on: an on-curve, off-subgroup G2 point.
  function test_precompileRejectsOffSubgroupG2() public {
    (bool ok,) = _pair([uint256(1), uint256(2), OFF_SUBGROUP_X1, OFF_SUBGROUP_X0, OFF_SUBGROUP_Y1, OFF_SUBGROUP_Y0]);
    emit log_named_string("0x08 rejects an off-subgroup G2 point", ok ? "NO - it accepted it" : "YES");
    assertFalse(ok, "precompile accepted an off-subgroup G2 point");
  }
}
