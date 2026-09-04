// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {OxideConstants} from "@generated/OxideConstants.gen.sol";

/// @notice Guards the sandwich margin the swap routes were sized against. `SwapEscrow` and `Pool` cap what a
///         sandwich can take with their minOuts, and the Curve 3pool's depth then makes taking even that much cost
///         more than it yields at `TX_AMOUNT_CAP` (2583 DAI): a 1% take on the 3pool needs a ~$26M front-run and
///         costs ~$7.8k, so it pays only against roughly 300 cap-size escrows sandwiched in one bundle. Both halves
///         of that argument are measured at the cap, so raising the cap invalidates it and this test fails until
///         someone re-measures against live pool depth and updates this constant to match.
///
/// @dev The measurements live in the PR descriptions:
///      https://github.com/aztec-labs-eng/oxide/pull/661 (minOuts) and
///      https://github.com/aztec-labs-eng/oxide/pull/677 (3pool depth).
contract SwapRouteDepthTest is Test {
  function test_TxAmountCapMatchesMeasuredMargin() external pure {
    assertEq(
      OxideConstants.TX_AMOUNT_CAP,
      2583e18,
      "TX_AMOUNT_CAP changed: re-measure the sandwich margin against live pool depth and update this constant"
    );
  }
}
