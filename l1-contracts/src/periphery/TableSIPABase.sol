// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Caps} from "@core/Caps.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Errors} from "@periphery/Errors.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";
import {SIPACore} from "@periphery/SIPACore.sol";

abstract contract TableSIPABase is SIPACore {
  using SafeERC20 for IERC20;

  struct TableArgs {
    bytes32 intentHash;
    bytes32 recoveryCommitment;
    uint256 rollupVersion;
    bool resweepable;
    IForwardingTable table;
  }

  event Sweep(address indexed token, address indexed portal, uint256 index, uint256 amount);

  function isTableBased() external pure override returns (bool) {
    return true;
  }

  function forwardingTable() external view returns (IForwardingTable) {
    return _tableArgs().table;
  }

  function sweep(address token, address relayer, bytes calldata intentData, bytes calldata proofs) external {
    TableArgs memory args = _tableArgs();

    require(args.table.ROLLUP_VERSION() == args.rollupVersion, Errors.SIPA__RollupVersionMismatch());
    _markSwept(args.resweepable);

    require(keccak256(intentData) == args.intentHash, Errors.SIPA__IntentDataMismatch());

    bytes32 recipientCommitment = _execute(token, intentData, proofs);
    _route(token, relayer, args, recipientCommitment);
  }

  function _route(address token, address relayer, TableArgs memory args, bytes32 recipientCommitment) private {
    (IOxidePortal portal, uint128 tip, uint128 depositFee, address beneficiary) = args.table.rowFor(token);

    uint256 balance = IERC20(token).balanceOf(address(this));
    uint256 fees = uint256(tip) + depositFee;
    require(balance > fees, Errors.SIPA__SweepBelowFees(balance, fees));

    uint256 amount = balance - fees;
    if (args.resweepable) {
      amount = Math.min(amount, Caps(address(portal)).TX_AMOUNT_CAP());
    }

    IERC20(token).safeTransfer(relayer, tip);
    if (depositFee > 0) {
      IERC20(token).safeTransfer(beneficiary, depositFee);
    }
    IERC20(token).forceApprove(address(portal), amount);
    (, uint256 index, uint256 creditedAmount) = portal.deposit(recipientCommitment, amount);

    emit Sweep(token, address(portal), index, creditedAmount);
  }

  function _tableArgs() internal view returns (TableArgs memory) {
    return abi.decode(_cloneArgs(), (TableArgs));
  }

  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    virtual
    returns (bytes32 recipientCommitment);
}
