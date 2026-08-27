// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@oz/utils/Address.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {Errors} from "@periphery/Errors.sol";
import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";

contract PlainWithdrawalExecutor {
  using SafeERC20 for IERC20;
  using Address for address;

  function execute(
    ITippedPortal _portal,
    bytes calldata _processData,
    IWithdrawalSubsidyManager _subsidyManager,
    uint256 _minPayout
  ) external returns (uint256 payout) {
    IERC20 token = _portal.UNDERLYING();
    require(
      _subsidyManager.PORTAL() == address(_portal) && _subsidyManager.EXECUTOR() == address(this)
        && _subsidyManager.TOKEN() == token,
      Errors.PlainWithdrawalExecutor__InvalidSubsidyManager()
    );
    uint256 balanceBefore = token.balanceOf(address(this));

    (IWithdrawalSubsidyManager.Operation operation, uint256 pathLength) = _operation(_processData);
    uint256 gasBefore = gasleft();
    bytes memory result = address(_portal).functionCall(_processData);
    uint256 processorTip = abi.decode(result, (uint256));
    uint256 tip = token.balanceOf(address(this)) - balanceBefore;
    require(tip == processorTip, Errors.PlainWithdrawalExecutor__TipMismatch());

    IWithdrawalSubsidyManager.Context memory context = IWithdrawalSubsidyManager.Context({
      operation: operation, pathLength: pathLength, measuredGasUsed: gasBefore - gasleft()
    });
    uint256 subsidy = _subsidyManager.claimWithdrawalSubsidy(context);
    payout = token.balanceOf(address(this)) - balanceBefore;
    require(payout == tip + subsidy, Errors.PlainWithdrawalExecutor__SubsidyMismatch());
    require(payout >= _minPayout, Errors.PlainWithdrawalExecutor__InsufficientPayout(payout, _minPayout));
    token.safeTransfer(msg.sender, payout);
  }

  function _operation(bytes calldata _processData)
    internal
    pure
    returns (IWithdrawalSubsidyManager.Operation operation, uint256 pathLength)
  {
    bytes4 selector = bytes4(_processData[:4]);
    if (selector == IOxidePortal.processWithdrawal.selector) {
      IOxidePortal.WithdrawArgs memory args = abi.decode(_processData[4:], (IOxidePortal.WithdrawArgs));
      return (IWithdrawalSubsidyManager.Operation.Withdrawal, args.path.length);
    }
    if (
      selector == IOxidePortal.processRefundFrozenNotes.selector
        || selector == IOxidePortal.processRefundFrozenDeposit.selector
    ) {
      return (IWithdrawalSubsidyManager.Operation.Refund, 0);
    }
    if (selector == IOxidePortal.processRefundUnprocessedDeposit.selector) {
      IOxidePortal.RefundUnprocessedDepositArgs memory args =
        abi.decode(_processData[4:], (IOxidePortal.RefundUnprocessedDepositArgs));
      return (IWithdrawalSubsidyManager.Operation.Refund, args.inboxSiblingPath.length);
    }
    revert Errors.PlainWithdrawalExecutor__UnsupportedProcess(selector);
  }
}
