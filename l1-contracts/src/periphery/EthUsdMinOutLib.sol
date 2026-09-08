// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {Errors} from "@periphery/Errors.sol";

/// @title EthUsdMinOutLib
/// @notice Prices a USD amount in ETH off the Chainlink ETH/USD feed, giving a swap a floor a sandwich attack
///         cannot push it under.
library EthUsdMinOutLib {
  uint256 internal constant BPS_DENOMINATOR = 10_000;

  /// @notice Oldest feed answer accepted: the mainnet ETH/USD heartbeat plus five minutes for the update to land.
  uint256 internal constant MAX_PRICE_AGE = 1 hours + 5 minutes;

  /// @notice Least ETH a swap of `_usdIn` should return at the feed price, after slippage.
  /// @dev Reverts on a non-positive answer or one older than `MAX_PRICE_AGE`. The feed's decimals cancel, so an
  ///      18-decimal USD input yields wei whatever the feed's precision.
  /// @param _feed Chainlink ETH/USD aggregator.
  /// @param _usdIn USD being swapped, in 18 decimals.
  /// @param _slippageBps Slippage allowance, in basis points.
  /// @return Minimum acceptable output, in wei.
  function ethMinOut(AggregatorV3Interface _feed, uint256 _usdIn, uint256 _slippageBps)
    internal
    view
    returns (uint256)
  {
    (, int256 answer,, uint256 updatedAt,) = _feed.latestRoundData();
    require(answer > 0, Errors.EthUsdMinOut__InvalidPrice(answer));
    require(block.timestamp - updatedAt <= MAX_PRICE_AGE, Errors.EthUsdMinOut__StalePrice(updatedAt));
    return (_usdIn * 10 ** _feed.decimals() * (BPS_DENOMINATOR - _slippageBps)) / (uint256(answer) * BPS_DENOMINATOR);
  }
}
