// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {MockUniversalRouter} from "@test/mocks/MockUniversalRouter.sol";

contract MockQuoterV2 {
  MockUniversalRouter public immutable ROUTER;

  constructor(MockUniversalRouter _router) {
    ROUTER = _router;
  }

  function quoteExactInput(bytes memory _path, uint256 _amountIn)
    external
    view
    returns (uint256 amountOut, uint160[] memory, uint32[] memory, uint256 gasEstimate)
  {
    address tokenOut;
    assembly {
      tokenOut := shr(96, mload(add(add(_path, 32), sub(mload(_path), 20))))
    }
    amountOut = (_amountIn * ROUTER.rate(tokenOut)) / 1e18;
    return (amountOut, new uint160[](0), new uint32[](0), 0);
  }
}
