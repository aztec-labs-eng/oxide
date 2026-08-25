// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test, console} from "forge-std/Test.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {P} from "@periphery/lib/bn254/Fp.sol";
import {HashToG1} from "@periphery/lib/bn254/HashToG1.sol";

/**
 * @notice Gas benchmark for hash-to-curve, reported per branch so the worst case is visible.
 *
 * The straight-line map takes one of three candidate x values, and each extra candidate costs one more `0x05`
 * call. Over random inputs the split is about 48% / 26% / 26%, so the mean sits well below the ceiling.
 *
 * The `resolveWithProof` callback runs one `hashToG1` per resolution. That call is a view call, so the ceiling
 * that matters is the sender's node `eth_call` cap, not a fee.
 */
contract HashToG1BenchTest is Test {
  /// @dev Both maps landing on the third candidate is the most expensive path the library has: eight `0x05`
  /// calls plus the expander. The ceiling sits above that with headroom, and guards against a regression that
  /// adds a whole modular exponentiation.
  uint256 internal constant WORST_CASE_CEILING = 60_000;

  function test_benchHashToG1() public view {
    bytes memory message = new bytes(284);
    for (uint256 i = 0; i < 284; i++) {
      message[i] = bytes1(uint8(i));
    }

    uint256 before = gasleft();
    HashToG1.hashToG1(message, OxideConstants.DST_INDEX);
    uint256 used = before - gasleft();
    console.log("hashToG1, 284-byte message ", used);
    assertLt(used, WORST_CASE_CEILING, "hashToG1 exceeded its ceiling");
  }

  /// @dev Reports the mean and the maximum over a sample, which is what the PR body quotes.
  function test_benchHashToG1Distribution() public view {
    uint256 samples = 32;
    uint256 total;
    uint256 max;
    uint256 min = type(uint256).max;
    for (uint256 i = 0; i < samples; i++) {
      bytes memory message = abi.encodePacked(keccak256(abi.encodePacked("bench", i)), new bytes(252));
      uint256 before = gasleft();
      HashToG1.hashToG1(message, OxideConstants.DST_INDEX);
      uint256 used = before - gasleft();
      total += used;
      if (used > max) max = used;
      if (used < min) min = used;
    }
    console.log("hashToG1 mean               ", total / samples);
    console.log("hashToG1 min                ", min);
    console.log("hashToG1 max                ", max);
    assertLt(max, WORST_CASE_CEILING, "hashToG1 exceeded its ceiling");
  }

  /// @dev Isolates the map, so a regression in the expander and a regression in the map stay distinguishable.
  function test_benchMapToCurveByBranch() public view {
    uint256[3] memory perBranch;
    bool[3] memory found;
    for (uint256 i = 0; i < 64 && !(found[0] && found[1] && found[2]); i++) {
      uint256 u = uint256(keccak256(abi.encodePacked("branch", i))) % P;
      uint256 before = gasleft();
      HashToG1.mapToCurve(u);
      uint256 used = before - gasleft();
      // One extra `0x05` call separates each branch, so the cost itself identifies which one ran.
      uint256 branch = used < 12_000 ? 0 : (used < 17_000 ? 1 : 2);
      if (!found[branch]) {
        found[branch] = true;
        perBranch[branch] = used;
      }
    }
    console.log("mapToCurve, first candidate ", perBranch[0]);
    console.log("mapToCurve, second candidate", perBranch[1]);
    console.log("mapToCurve, third candidate ", perBranch[2]);
    assertTrue(found[0] && found[1] && found[2], "the sample did not reach every branch");
  }
}
