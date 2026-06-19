// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositPool} from "./interfaces/IDepositPool.sol";
import {ITEEPortalDeposit} from "@core/interfaces/ITEEPortalDeposit.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {SafeERC20} from "@oz/token/ERC20/utils/SafeERC20.sol";

/// @notice Minimal deposit pool that just deposits to portal.
// TODO(GK-713): real impl (fee/tip/subsidy + stablecoin→DAI swap); this is a bare forwarder.
// https://linear.app/aztec-labs/issue/GK-713/implement-real-depositpool-tip-subsidy-fee-stablecoindai-swap
contract DepositPool is IDepositPool {
  using SafeERC20 for IERC20;

  error NotOwner();
  error NoPortalForToken(address token);

  /// @notice Rollup version this pool routes deposits to; sweeps assert it matches their own pin.
  uint32 internal immutable VERSION;
  /// @notice Address allowed to register token -> portal routes.
  address public immutable owner;

  /// @notice The portal that escrows deposits for a given underlying token.
  mapping(address token => ITEEPortalDeposit portal) public portals;

  constructor(uint32 _rollupVersion, address _owner) {
    VERSION = _rollupVersion;
    owner = _owner;
  }

  /// @notice Register the portal that deposits of `token` are forwarded into.
  function registerPortal(address token, ITEEPortalDeposit portal) external {
    require(msg.sender == owner, NotOwner());
    portals[token] = portal;
  }

  /// @inheritdoc IDepositPool
  function rollupVersion() external view override returns (uint32) {
    return VERSION;
  }

  /// @inheritdoc IDepositPool
  function tippedDeposit(address token, address relayer, uint256 amount, bytes32 recipientHash, address subsidyManager)
    external
    override
    returns (bytes32 key, uint256 index, uint256 forwardedAmount)
  {
    // No tip and no subsidy in the bare forwarder; the full swept balance goes to the portal.
    relayer;
    subsidyManager;

    ITEEPortalDeposit portal = portals[token];
    require(address(portal) != address(0), NoPortalForToken(token));

    IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
    IERC20(token).forceApprove(address(portal), amount);
    (key, index) = portal.deposit(recipientHash, amount);
    forwardedAmount = amount;
  }
}
