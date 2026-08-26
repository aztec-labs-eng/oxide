// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

interface IDepositSwapHelper {
  /// @notice Return the token produced by this helper.
  function outputToken() external view returns (IERC20);

  /// @notice Pull and swap caller-held `inputToken`, then send the output to `recipient`.
  function swap(IERC20 inputToken, uint256 amountIn, address recipient) external;
}
