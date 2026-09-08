// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Aztec Labs.
pragma solidity >=0.8.27;

import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/// @title IFPCFunder
/// @notice Turns the funding cuts the Portal collects into fee juice for the FPC every user shares. One variant per
///         deployment, differing in the token it takes in and the swap route it takes out.
interface IFPCFunder {
  /// @notice Emitted by a successful funding.
  /// @param feeAssetAmount Fee asset deposited to L2.
  /// @param bounty Input token paid to the caller.
  /// @param key Inbox message key of the deposit.
  /// @param index Inbox leaf index of the deposit.
  event Funded(uint256 feeAssetAmount, uint256 bounty, bytes32 key, uint256 index);

  /// @notice Swap the balance held here into the fee asset and deposit it to L2 for `L2_BENEFICIARY`, keeping a
  ///         bounty for the caller.
  /// @dev Permissionless, and reverts while the balance is below the fundable minimum. The bounty is a share of the
  ///      balance that grows with the time since the last successful call, so the call eventually becomes worth
  ///      making at any balance above that minimum.
  /// @return key Inbox message key of the fee juice deposit.
  /// @return index Inbox leaf index of the fee juice deposit.
  function swapAndDepositAsFeeJuice() external returns (bytes32 key, uint256 index);

  /// @notice The balance held and the bounty a funding in this block would pay its caller.
  /// @return balance Input token held here.
  /// @return bounty Input token the caller would keep. Zero when `balance` is too low to fund, since the call would
  ///         revert.
  function quoteBalanceAndBounty() external view returns (uint256 balance, uint256 bounty);

  /// @notice The token the funder swaps from, and pays the bounty in.
  function inputToken() external view returns (IERC20);

  /// @notice The token deposited to L2 as fee juice.
  function FEE_ASSET() external view returns (IERC20);

  /// @notice The portal the fee juice deposit goes through.
  function FEE_JUICE_PORTAL() external view returns (IFeeJuicePortal);

  /// @notice The L2 address every deposit credits.
  function L2_BENEFICIARY() external view returns (bytes32);
}
