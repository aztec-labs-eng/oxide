// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/// @notice Converts one pinned input token into one pinned output token.
interface IDepositSwapAdapter {
  function INPUT_TOKEN() external view returns (IERC20);

  function OUTPUT_TOKEN() external view returns (IERC20);

  /// @notice Pull input tokens from the caller. Send the output to the caller.
  function swap(uint256 amountIn) external returns (uint256 amountOut);
}
