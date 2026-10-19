// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

interface IStakeSwapper {
  function TOKEN_IN() external view returns (IERC20);

  function TOKEN_OUT() external view returns (IERC20);

  function swap(uint256 _amountIn, uint256 _minAmountOut, address _recipient) external returns (uint256 amountOut);
}
