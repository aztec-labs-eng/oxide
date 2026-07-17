// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/**
 * @title IDepositSubsidyManager
 * @notice Interface a deposit-flow subsidy manager exposes to the Atlatl Pool. The Pool consults a caller-selected
 *         manager while sweeping a deposit and drains the quoted subsidy through `release`.
 */
interface IDepositSubsidyManager {
  /// @notice Extra subsidy to top up a deposit's relayer reward beyond the sender-funded `_fee`.
  function depositSubsidy(address _portal, IERC20 _token, uint256 _fee) external view returns (uint256);

  /// @notice Pay accumulated subsidy out of the manager to `_to`. The Pool calls this with the subsidy it quoted
  ///         through `depositSubsidy`.
  function release(IERC20 _token, uint256 _amount, address _to) external;
}
