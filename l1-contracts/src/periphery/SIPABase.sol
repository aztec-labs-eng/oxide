// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Errors} from "@periphery/Errors.sol";
import {SIPACore} from "@periphery/SIPACore.sol";

abstract contract SIPABase is SIPACore {
  using SafeERC20 for IERC20;

  struct Routing {
    address token;
    address feeRecipient;
    uint256 fee;
    bytes32 remainderRecipient;
  }

  IOxidePortal public immutable PORTAL;
  IERC20 public immutable UNDERLYING;
  uint256 public immutable DEPOSIT_FEE;

  uint256 private immutable PORTAL_ROLLUP_VERSION;

  constructor(IOxidePortal portal_, uint256 fee) {
    require(address(portal_) != address(0), Errors.SIPA__ZeroPortal());
    require(fee > 0, Errors.SIPA__ZeroDepositFee());
    PORTAL = portal_;
    UNDERLYING = IERC20(address(portal_.UNDERLYING()));
    DEPOSIT_FEE = fee;
    PORTAL_ROLLUP_VERSION = portal_.ROLLUP_VERSION();
  }

  event Sweep(uint256 index, uint256 amount);

  function isTableBased() external pure override returns (bool) {
    return false;
  }

  function portal() external view returns (IOxidePortal) {
    return PORTAL;
  }

  function depositFee() external view returns (uint256) {
    return DEPOSIT_FEE;
  }

  function sweep(address token, address relayer, bytes calldata intentData, bytes calldata proofs) external {
    Args memory args = _args();

    require(PORTAL_ROLLUP_VERSION == args.rollupVersion, Errors.SIPA__RollupVersionMismatch());
    _markSwept(args.resweepable);

    require(keccak256(intentData) == args.intentHash, Errors.SIPA__IntentDataMismatch());

    Routing memory routing = _execute(token, intentData, proofs);
    _route(relayer, routing);
  }

  function _route(address relayer, Routing memory routing) private {
    IERC20 token = IERC20(routing.token);
    require(token == UNDERLYING, Errors.SIPA__TokenNotPortalUnderlying(address(token)));

    uint256 balance = token.balanceOf(address(this));
    require(balance > 0, Errors.SIPA__EmptyBalance());

    if (routing.fee > 0) {
      require(routing.fee >= DEPOSIT_FEE, Errors.SIPA__FeeBelowDepositFee(routing.fee, DEPOSIT_FEE));
      uint256 feeRecipientCut = routing.fee - DEPOSIT_FEE;
      if (feeRecipientCut > 0) {
        token.safeTransfer(routing.feeRecipient, feeRecipientCut);
        balance -= feeRecipientCut;
      }
    }

    require(balance > DEPOSIT_FEE, Errors.SIPA__SweepBelowDepositFee(balance, DEPOSIT_FEE));
    uint256 bridged = balance - DEPOSIT_FEE;

    token.safeTransfer(relayer, DEPOSIT_FEE);
    token.forceApprove(address(PORTAL), bridged);
    (, uint256 index, uint256 creditedAmount) = PORTAL.deposit(routing.remainderRecipient, bridged);

    emit Sweep(index, creditedAmount);
  }

  function _execute(address token, bytes calldata intentData, bytes calldata proofs)
    internal
    virtual
    returns (Routing memory);
}
