// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Test} from "forge-std/Test.sol";

import {DEFAULT_TX_AMOUNT_CAP} from "../../script/DeployOxide.s.sol";

contract SwapRouteDepthTest is Test {
  // solhint-disable oxide/no-comments
  // TODO(OX-1561): check the DAI portal's cap in the deploy config, not the DeployOxide default.
  // solhint-enable oxide/no-comments
  function test_TxAmountCapMatchesMeasuredMargin() external pure {
    assertEq(
      DEFAULT_TX_AMOUNT_CAP,
      2583e18,
      "DAI transaction amount cap changed: re-measure the sandwich margin against live pool depth"
    );
  }
}
