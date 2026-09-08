// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Errors} from "@periphery/Errors.sol";

/// @title OperationExecutor
/// @notice Runs a call for a caller who is being paid in tokens for making it, and guarantees the caller either
///         receives at least the reward it asked for or the whole transaction reverts.
contract OperationExecutor {
  using SafeERC20 for IERC20;

  /// @notice Calls `_target` and forwards this contract's whole `_payoutToken` balance to the caller.
  /// @dev Reverts if the inner call reverts or if the balance ends below `_minPayout`. The balance is swept in
  ///      full, so any `_payoutToken` sitting here beforehand is paid out with the reward.
  /// @param _target Contract to call.
  /// @param _data Calldata to call `_target` with.
  /// @param _payoutToken Token the reward arrives in.
  /// @param _minPayout Smallest payout the caller will accept.
  /// @return payout Amount transferred to the caller.
  function execute(address _target, bytes calldata _data, IERC20 _payoutToken, uint256 _minPayout)
    external
    returns (uint256 payout)
  {
    Address.functionCall(_target, _data);

    payout = _payoutToken.balanceOf(address(this));
    require(payout >= _minPayout, Errors.OperationExecutor__InsufficientPayout(payout, _minPayout));
    _payoutToken.safeTransfer(msg.sender, payout);
  }
}
