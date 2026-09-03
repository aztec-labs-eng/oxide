// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/**
 * @title ITippedPortal
 * @notice The part of a Portal the deposit Pool registry sees: the token the Portal escrows, which
 *         the Pool binds to the Portal at registration.
 * @dev    Transitional: the Portal owns prover claims directly now, so this interface no longer
 *         carries any reward surface. A later change deletes it together with the Pool.
 */
interface ITippedPortal {
  /// @notice Underlying ERC20 the Portal escrows. The Pool enforces one Portal per token at
  ///         registration and caches this so deposits route through the right rail.
  function UNDERLYING() external view returns (IERC20);
}
