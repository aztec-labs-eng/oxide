// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/** Generic reward context and state exposed by tipped Portals. */
interface ITippedPortal {
  /// @notice Underlying ERC20 the Portal escrows.
  function UNDERLYING() external view returns (IERC20);

  function L2_PORTAL() external view returns (bytes32);

}
