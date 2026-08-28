// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/// @notice Executes one Portal-funded withdrawal.
interface IWithdrawalExecutor {
  /// @notice Execute a withdrawal after the Portal transfers `amount` of `asset` to this contract.
  function execute(IERC20 asset, uint256 amount, bytes calldata userPayload, bytes calldata relayerPayload) external;
}
