// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/**
 * @title IDepositSubsidyManager
 * @notice Interface every deposit-flow subsidy manager exposes to the Atlatl Pool. The Pool consults
 *         a caller-selected manager during `relayedDeposit` and pays the quoted subsidy out through `release`.
 */
interface IDepositSubsidyManager {
  /// @notice Extra subsidy to top up a deposit's relayer reward beyond the sender-funded `_fee`. `_gasUsed` is the
  ///         gas the Pool measured around this deposit's work; a farm-safe manager refunds at most what the caller
  ///         verifiably burned, so no caller profits from sweeping its own deposit.
  function depositSubsidy(address _portal, IERC20 _token, uint256 _fee, uint256 _gasUsed)
    external
    view
    returns (uint256);

  /// @notice Pay quoted subsidy out of the manager to `_to`. The Pool calls this once per deposit.
  function release(IERC20 _token, uint256 _amount, address _to) external;
}
