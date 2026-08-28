// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IWithdrawalSubsidyManager} from "./interfaces/IWithdrawalSubsidyManager.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Errors} from "@periphery/Errors.sol";

/**
 * @title Pool
 * @notice Permissionless entry point for temporary exit reward settlement.
 *         Each Pool serves one Portal and one immutable underlying token.
 */
contract Pool is Ownable {
  IRollup public immutable ROLLUP;
  IOutbox public immutable OUTBOX;

  /// @notice Version of the `ROLLUP` from above.
  uint256 public immutable ROLLUP_VERSION;

  /// @notice The only underlying token this Pool serves.
  IERC20 public immutable TOKEN;

  /// @notice The only Portal this Pool serves. The owner binds it once after deployment.
  ITippedPortal public $portal;

  struct ProcessWithdrawalRequest {
    bytes processData;
    ITippedPortal.RewardContext subsidyContext;
  }

  constructor(IRollup _rollup, IERC20 _token, address _owner) Ownable(_owner) {
    require(address(_token) != address(0), Errors.Pool__InvalidToken());
    ROLLUP = _rollup;
    OUTBOX = _rollup.getOutbox();
    ROLLUP_VERSION = _rollup.getVersion();
    TOKEN = _token;
  }

  // ─── Portal binding ───

  /**
   * @notice Bind the Portal once. The Portal must use this Pool, token, Rollup, Outbox, and version.
   */
  function bindPortal(ITippedPortal _portal) external onlyOwner {
    require(address(_portal) != address(0), Errors.Pool__InvalidPortal());
    require(address($portal) == address(0), Errors.Pool__PortalAlreadyBound());
    require(_portal.POOL() == address(this), Errors.Pool__WrongRewardPool());
    require(_portal.UNDERLYING() == TOKEN, Errors.Pool__WrongToken());
    require(_portal.ROLLUP() == ROLLUP, Errors.Pool__WrongRollup());
    require(_portal.OUTBOX() == OUTBOX, Errors.Pool__WrongOutbox());
    require(_portal.ROLLUP_VERSION() == ROLLUP_VERSION, Errors.Pool__WrongRollupVersion());

    $portal = _portal;
  }

  // ─── processor flow ───

  /// @notice Relay one withdrawal or refund and settle its processor reward.
  /// @dev The subsidy quote remains batch-shaped until the exit subsidy is replaced. This call always quotes one
  /// successful operation. The return value lets relayers inspect the subsidy through `eth_call`.
  function relayExit(IWithdrawalSubsidyManager _subsidyManager, ProcessWithdrawalRequest calldata _request)
    external
    returns (uint256 subsidy)
  {
    uint256 startGas = gasleft();
    require(address(_subsidyManager) != address(0), Errors.Pool__MissingSubsidyManager());
    ITippedPortal portal = $portal;
    require(address(portal) != address(0), Errors.Pool__PortalNotRegistered());

    ITippedPortal.RewardContext memory portalContext = portal.processWithdrawal(_request.processData);
    _assertContextsMatch(portalContext, _request.subsidyContext);
    subsidy = _subsidyManager.batchWithdrawalSubsidy(address(portal), 1, portalContext.pathLength, startGas - gasleft());

    _settleTo(portal, _subsidyManager, TOKEN, msg.sender, portalContext.tip, subsidy);
  }

  function _settleTo(
    ITippedPortal _portal,
    IWithdrawalSubsidyManager _subsidyManager,
    IERC20 _token,
    address _recipient,
    uint256 _totalTip,
    uint256 _totalSubsidy
  ) internal {
    if (_totalTip > 0) {
      _portal.release(_totalTip, _recipient);
    }
    if (_totalSubsidy > 0) {
      _subsidyManager.release(_token, _totalSubsidy, _recipient);
    }
  }

  function _assertContextsMatch(ITippedPortal.RewardContext memory _a, ITippedPortal.RewardContext calldata _b)
    private
    pure
  {
    require(
      _a.operationSelector == _b.operationSelector && _a.epochNumber == _b.epochNumber
        && _a.messageLeafIndex == _b.messageLeafIndex && _a.pathLength == _b.pathLength && _a.tip == _b.tip
        && keccak256(_a.policyData) == keccak256(_b.policyData),
      Errors.Pool__ContextMismatch()
    );
  }
}
