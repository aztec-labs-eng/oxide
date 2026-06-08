// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ITippedPortal} from "./interfaces/ITippedPortal.sol";

/**
 * @title Pool
 * @notice Atlatl reward Pool. Permissionless processor and prover entry point for tipped
 *         withdrawal-shaped operations on any registered Portal.
 *
 *         One Portal per underlying ERC20 — governance registers each Portal before processors
 *         or provers can target it, and the Pool refuses double-registration so two Portals
 *         can't claim the same token's escrow rail.
 */
contract Pool is Ownable {
  /// @notice Registered Portal for each underlying token. At most one Portal per token.
  mapping(IERC20 token => ITippedPortal portal) public $portalFor;
  /// @notice Underlying token of each registered Portal, cached at registration so processing
  ///         doesn't have to re-read the Portal's `UNDERLYING()` every batch.
  mapping(ITippedPortal portal => IERC20 token) public $tokenOf;
  /// @notice Whether a Portal has been registered. Separate from `$tokenOf` so callers don't
  ///         have to compare to `IERC20(address(0))` to detect "not registered".
  mapping(ITippedPortal portal => bool registered) public $isRegistered;

  /// @notice Emitted when governance registers a Portal/token pair. Always emitted exactly once
  ///         per Portal — re-registration reverts.
  event PortalRegistered(address indexed portal, address indexed token);

  /// @notice Raised when a Portal claims `address(0)` as its underlying — registration would
  ///         leave the Pool unable to route releases.
  error InvalidToken();
  /// @notice Raised when the underlying token already maps to a different (registered) Portal.
  error PortalAlreadyRegisteredForToken();
  /// @notice Raised when the Portal's `POOL()` doesn't match this contract — the Portal would
  ///         reject any tipped finalisation we submit on its behalf.
  error WrongRewardPool();

  constructor(address _owner) Ownable(_owner) {}

  /**
   * @notice Bind `_portal` to its underlying ERC20 so processors and provers can target it
   *         through this Pool. Reverts if the Portal points at a different Pool, claims the zero
   *         token, or shares a token with an already-registered Portal.
   */
  function registerPortal(ITippedPortal _portal) external onlyOwner {
    IERC20 token = _portal.UNDERLYING();
    require(address(token) != address(0), InvalidToken());
    require(address($portalFor[token]) == address(0), PortalAlreadyRegisteredForToken());
    require(_portal.POOL() == address(this), WrongRewardPool());

    $portalFor[token] = _portal;
    $tokenOf[_portal] = token;
    $isRegistered[_portal] = true;

    emit PortalRegistered(address(_portal), address(token));
  }

  // TODO: processWithdrawals, claimProverRewards, first-prover capture.
}
