// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {MockQuoterV2} from "@test/mocks/MockQuoterV2.sol";
import {MockUniversalRouter} from "@test/mocks/MockUniversalRouter.sol";

contract MockQuoterV2Test is Test {
  function test_QuotesTheRouterRateOfThePathsLastToken() external {
    MockUniversalRouter router = new MockUniversalRouter();
    MockQuoterV2 quoter = new MockQuoterV2(router);
    address tokenIn = makeAddr("in");
    address tokenOut = makeAddr("out");
    router.setRate(tokenOut, 4e14);

    (uint256 amountOut,,,) = quoter.quoteExactInput(abi.encodePacked(tokenIn, uint24(500), tokenOut), 1000e18);

    assertEq(amountOut, 0.4e18);
  }
}
