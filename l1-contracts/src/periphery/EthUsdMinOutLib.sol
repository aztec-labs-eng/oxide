// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Derives the minimum ETH output of a USD-denominated swap from the Chainlink ETH/USD feed, so a swap cannot
///         be sandwiched.
library EthUsdMinOutLib {
  uint256 internal constant BPS_DENOMINATOR = 10_000;
  /// @notice Oldest answer accepted: the mainnet ETH/USD feed heartbeat plus a 5 minutes extra for the new price to
  /// land onchain.
  uint256 internal constant MAX_PRICE_AGE = 1 hours + 5 minutes;

  /// @notice Minimum ETH output (wei) for `_usdIn` (18-decimal USD units) priced by `_feed`, less `_slippageBps`.
  function ethMinOut(AggregatorV3Interface _feed, uint256 _usdIn, uint256 _slippageBps)
    internal
    view
    returns (uint256)
  {
    (, int256 answer,, uint256 updatedAt,) = _feed.latestRoundData();
    require(answer > 0, Errors.EthUsdMinOut__InvalidPrice(answer));
    require(block.timestamp - updatedAt <= MAX_PRICE_AGE, Errors.EthUsdMinOut__StalePrice(updatedAt));
    // usdIn [1e18 USD] * 10^feedDecimals / answer [USD * 10^feedDecimals per ETH] = wei, then less the slippage.
    return (_usdIn * 10 ** _feed.decimals() * (BPS_DENOMINATOR - _slippageBps)) / (uint256(answer) * BPS_DENOMINATOR);
  }
}
