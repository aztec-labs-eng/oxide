// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {OxideConstants} from "@generated/OxideConstants.gen.sol";

/// @notice Guards the sandwich margin measured in PR #677 for `SwapEscrow`'s and `FPCFunderDAI`'s zero-min-out DAI
///         hops through the Curve 3pool: at `TX_AMOUNT_CAP` 2583 DAI, the pool's depth makes a sandwich lose money
///         at any extraction level (3pool DAI/USDC/USDT margins 4x-11x cap; the v3 USDC/WETH 0.05% leg 14x cap at
///         a $300M front-run). Raising the cap changes that margin, so this test fails until someone re-measures
///         the margin against live pool depth and updates this constant to match.
///
/// Relevant PRs: 1) PR that implemented this with measurements in the description
///                  https://github.com/aztec-labs-eng/oxide/pull/677
///               2) Alternative implementing protection via Chainlink oracle. Consider merging if this becomes an
///                  issue again.
///                  https://github.com/aztec-labs-eng/oxide/pull/661
contract SwapRouteDepthTest is Test {
  function test_TxAmountCapMatchesMeasuredMargin() external pure {
    assertEq(
      OxideConstants.TX_AMOUNT_CAP,
      2583e18,
      "TX_AMOUNT_CAP changed: re-measure the sandwich margin against live pool depth and update this constant"
    );
  }
}
