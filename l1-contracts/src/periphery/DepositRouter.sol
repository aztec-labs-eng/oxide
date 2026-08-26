// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";
import {IDepositRouter} from "./interfaces/IDepositRouter.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {Errors} from "@periphery/Errors.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {IResolver} from "./interfaces/IResolver.sol";

/// @notice Relays registry-deployed SIPA deposits into one pinned Portal.
contract DepositRouter is IDepositRouter {
  using SafeERC20 for IERC20;

  IRollup public immutable ROLLUP;
  IOutbox public immutable OUTBOX;

  /// @notice Version of the `ROLLUP` from above.
  uint256 public immutable ROLLUP_VERSION;

  /// @notice The registry whose latest resolution module authenticates SIPA clones; the DepositRouter asks that
  ///         module whether a `relayedDeposit` caller is one.
  address public immutable ACCOUNT_REGISTRY;

  /// @notice The single Portal this DepositRouter serves.
  IOxidePortal public immutable PORTAL;
  /// @notice Underlying ERC20 of `PORTAL`.
  IERC20 public immutable TOKEN;
  /// @notice Sender-funded fee paid to the relayer in `TOKEN` base units.
  uint256 public immutable DEPOSIT_FEE;

  constructor(IRollup _rollup, address _accountRegistry, IOxidePortal _portal, uint256 _depositFee) {
    require(_accountRegistry != address(0), Errors.DepositRouter__MissingAccountRegistry());
    ROLLUP = _rollup;
    OUTBOX = _rollup.getOutbox();
    ROLLUP_VERSION = _rollup.getVersion();
    ACCOUNT_REGISTRY = _accountRegistry;

    IERC20 token = _portal.UNDERLYING();
    require(address(token) != address(0), Errors.DepositRouter__InvalidToken());
    PORTAL = _portal;
    TOKEN = token;
    DEPOSIT_FEE = _depositFee;

    // Portal pulls deposits from the DepositRouter via transferFrom; approve once here instead of per deposit.
    token.forceApprove(address(_portal), type(uint256).max);
  }

  // ─── deposit flow ───

  /// @inheritdoc IDepositRouter
  function rollupVersion() external view override returns (uint256) {
    return ROLLUP_VERSION;
  }

  /// @inheritdoc IDepositRouter
  function relayedDeposit(address sentToken, address relayer, uint256 amount, bytes32 recipientCommitment)
    external
    override
    returns (bytes32 key, uint256 index, uint256 creditedAmount)
  {
    _requireSIPACaller();

    require(sentToken == address(TOKEN), Errors.DepositRouter__NoPortalForToken(sentToken));
    TOKEN.safeTransferFrom(msg.sender, address(this), amount);

    uint256 depositFee = DEPOSIT_FEE;
    require(amount > depositFee, Errors.DepositRouter__DepositBelowFee(amount, depositFee));

    (key, index, creditedAmount) =
      IOxidePortalDeposit(address(PORTAL)).deposit(recipientCommitment, amount - depositFee);

    if (depositFee > 0) {
      TOKEN.safeTransfer(relayer, depositFee);
    }
  }

  /**
   * Rejects any caller other than a factory-deployed SIPA clone of a blessed intent implementation. The registry's
   * latest resolution module owns the re-derivation over its blessed set, so a new intent is a new module
   * plus a registry re-point — no DepositRouter change.
   */
  function _requireSIPACaller() private view {
    IResolver resolver = IResolver(AccountRegistry(ACCOUNT_REGISTRY).latestResolver());
    require(resolver.isSIPA(msg.sender), Errors.DepositRouter__CallerNotSIPA(msg.sender));
  }
}
