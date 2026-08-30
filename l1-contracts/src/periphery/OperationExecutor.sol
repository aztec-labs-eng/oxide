// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Errors} from "@periphery/Errors.sol";

contract OperationExecutor {
  using SafeERC20 for IERC20;

  bool private transient $entered;

  modifier nonReentrant() {
    require(!$entered, Errors.OperationExecutor__ReentrantCall());
    $entered = true;
    _;
    $entered = false;
  }

  /**
   * Executes an operation while giving a caller the guarantee of receiving at least `_minPayout` as a reward
   */
  function execute(address _target, bytes calldata _data, IERC20 _payoutToken, uint256 _minPayout)
    external
    nonReentrant
    returns (uint256 payout)
  {
    uint256 balanceBefore = _payoutToken.balanceOf(address(this));
    Address.functionCall(_target, _data);

    payout = _payoutToken.balanceOf(address(this)) - balanceBefore;
    require(payout >= _minPayout, Errors.OperationExecutor__InsufficientPayout(payout, _minPayout));
    _payoutToken.safeTransfer(msg.sender, payout);
  }
}
