// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";

contract PlainWithdrawalExecutor {
  using SafeERC20 for IERC20;

  function execute(ITippedPortal _portal, bytes calldata _processData, uint256 _minPayout)
    external
    returns (uint256 payout)
  {
    IERC20 token = _portal.UNDERLYING();
    uint256 balanceBefore = token.balanceOf(address(this));

    uint256 processorTip = _portal.processWithdrawal(_processData);
    payout = token.balanceOf(address(this)) - balanceBefore;
    require(payout == processorTip, Errors.PlainWithdrawalExecutor__TipMismatch());
    require(payout >= _minPayout, Errors.PlainWithdrawalExecutor__InsufficientPayout(payout, _minPayout));
    token.safeTransfer(msg.sender, payout);
  }
}
