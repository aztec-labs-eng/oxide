// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Errors} from "@periphery/Errors.sol";

/**
 * @title OperationExecutor
 * @notice Permissionless executor for broadcast L1 operations: calls `target` with `data`, requires the call to have
 *         paid this contract at least `minPayout` of `payoutToken`, then forwards the full token balance to the
 *         caller. Meant to be submitted through a private mempool (e.g. Flashbots Protect) so a lost race or an
 *         unprofitable operation reverts without ever landing on-chain.
 */
contract OperationExecutor {
  using SafeERC20 for IERC20;

  /// @return payout The payout-token amount sent to the caller: the contract's full post-call balance, so any
  ///         pre-existing dust is swept along. `eth_call` this with `_minPayout = 0` to quote an operation.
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
