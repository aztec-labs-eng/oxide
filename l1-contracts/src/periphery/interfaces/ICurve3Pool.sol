// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

/// @title ICurve3Pool
/// @notice The part of the Curve 3pool (DAI/USDC/USDT) the swap routes in this repo call.
interface ICurve3Pool {
  /// @notice The token held at coin index `_i`.
  /// @param _i Coin index.
  /// @return The token address.
  function coins(uint256 _i) external view returns (address);

  /// @notice Swap `_dx` of coin `_i` into coin `_j`, reverting below `_minDy`.
  /// @dev The pool is a legacy Vyper contract and returns nothing, so the output has to be read as a balance delta.
  /// @param _i Coin index sold.
  /// @param _j Coin index bought.
  /// @param _dx Amount sold.
  /// @param _minDy Least output accepted.
  function exchange(int128 _i, int128 _j, uint256 _dx, uint256 _minDy) external;
}
