// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/// @notice Common surface of the per-deployment FPC funder variants.
interface IFPCFunder {
  event Funded(uint256 feeAssetAmount, uint256 bounty, bytes32 key, uint256 index);

  /// @notice Swap the balance into the fee asset and deposit it to Aztec for `L2_BENEFICIARY`. Permissionless;
  ///         pays the caller a bounty share of the balance that ramps up with time since the last call.
  function swapAndDepositAsFeeJuice() external returns (bytes32 key, uint256 index);

  /// @notice Balance of the input token and the caller bounty a `swapAndDepositAsFeeJuice()` in this block pays.
  ///         The bounty is zero when the balance is below the fundable minimum: the call would revert.
  function quoteBalanceAndBounty() external view returns (uint256 balance, uint256 bounty);

  /// @notice The input token; the bounty is paid in it.
  function inputToken() external view returns (IERC20);

  function FEE_ASSET() external view returns (IERC20);

  function FEE_JUICE_PORTAL() external view returns (IFeeJuicePortal);

  function L2_BENEFICIARY() external view returns (bytes32);
}
