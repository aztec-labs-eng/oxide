// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

/// @dev Chainlink feed stub with a fixed answer.
contract MockV3Aggregator is AggregatorV3Interface {
  uint8 internal feedDecimals;
  int256 internal answer;

  constructor(uint8 _decimals, int256 _answer) {
    feedDecimals = _decimals;
    answer = _answer;
  }

  function decimals() external view override returns (uint8) {
    return feedDecimals;
  }

  function latestRoundData() external view override returns (uint80, int256, uint256, uint256, uint80) {
    return (0, answer, 0, block.timestamp, 0);
  }
}
