// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

/// @notice Call surface of a Curve stableswap-ng pool, as used by the Pool's deposit swap.
interface ICurveStableSwapNg {
  function coins(uint256 _i) external view returns (address);

  /// @notice EMA price of coin `_i + 1` denominated in coin 0, 1e18-scaled. Manipulation within a block does not
  ///         move it, which makes it a sandwich-resistant min-out anchor.
  function price_oracle(uint256 _i) external view returns (uint256);

  function exchange(int128 _i, int128 _j, uint256 _dx, uint256 _minDy, address _receiver) external returns (uint256 dy);
}
