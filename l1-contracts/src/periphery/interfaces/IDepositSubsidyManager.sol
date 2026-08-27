// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/// @notice Quotes and pays subsidies for canonical SIPA deposits.
interface IDepositSubsidyManager {
  /// @notice Quote the subsidy for a sweep funded with `sentToken`.
  function depositSubsidy(IERC20 sentToken) external view returns (uint256);

  /// @notice Quote and pay the subsidy for a completed canonical SIPA deposit.
  function claimDepositSubsidy(IERC20 sentToken, address relayer) external returns (uint256 subsidy);
}
