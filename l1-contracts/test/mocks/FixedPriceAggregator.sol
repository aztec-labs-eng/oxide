// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

contract FixedPriceAggregator is AggregatorV3Interface {
  uint8 internal immutable FEED_DECIMALS;
  int256 internal immutable ANSWER;

  constructor(uint8 _decimals, int256 _answer) {
    FEED_DECIMALS = _decimals;
    ANSWER = _answer;
  }

  function decimals() external view override returns (uint8) {
    return FEED_DECIMALS;
  }

  function latestRoundData() external view override returns (uint80, int256, uint256, uint256, uint80) {
    return (0, ANSWER, block.timestamp, block.timestamp, 0);
  }
}
