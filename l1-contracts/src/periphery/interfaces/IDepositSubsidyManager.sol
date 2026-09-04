// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/**
 * @title IDepositSubsidyManager
 * @notice What the deployed Atlatl Pool calls on a deposit-flow subsidy manager during `relayedDeposit`.
 *
 * @dev    Both members are vestigial, and a manager implements them only because the Pool is immutable and calls
 *         them. Neither prices anything: a subsidy is a refund of what a sweep measurably burnt, and nothing inside
 *         `relayedDeposit` can measure that — the intent's own work has already run by the time the Pool is
 *         reached. `DepositSubsidyManager.sweepForSubsidy` is where a sweep earns its subsidy. Answer `0` from
 *         `depositSubsidy`, which leaves the Pool's `release` leg unreachable.
 */
interface IDepositSubsidyManager {
  /// @notice Always zero. See the note on this interface.
  function depositSubsidy(address _portal, IERC20 _token, uint256 _fee) external view returns (uint256);

  /// @notice Unreachable while `depositSubsidy` answers zero. See the note on this interface.
  function release(IERC20 _token, uint256 _amount, address _to) external;
}
