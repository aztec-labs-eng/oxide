// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Errors} from "@periphery/Errors.sol";

contract OperationExecutor {
  using SafeERC20 for IERC20;

  // Let the caller name the payout recipient instead of always paying msg.sender:
  // https://linear.app/aztec-labs/issue/OX-1649/operationexecutorexecute-let-the-caller-name-the-payout-recipient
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
