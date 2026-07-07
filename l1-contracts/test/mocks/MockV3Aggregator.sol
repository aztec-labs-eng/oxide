// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

/// @dev Chainlink feed stub with settable answer, timestamp, and a revert toggle.
contract MockV3Aggregator is AggregatorV3Interface {
  uint8 internal feedDecimals;
  int256 internal answer;
  uint256 internal updatedAt;
  bool internal reverting;

  constructor(uint8 _decimals, int256 _answer) {
    feedDecimals = _decimals;
    answer = _answer;
    updatedAt = block.timestamp;
  }

  function setAnswer(int256 _answer, uint256 _updatedAt) external {
    answer = _answer;
    updatedAt = _updatedAt;
  }

  function setReverting(bool _reverting) external {
    reverting = _reverting;
  }

  function decimals() external view override returns (uint8) {
    require(!reverting, "MockV3Aggregator: reverting");
    return feedDecimals;
  }

  function latestRoundData() external view override returns (uint80, int256, uint256, uint256, uint80) {
    require(!reverting, "MockV3Aggregator: reverting");
    return (0, answer, 0, updatedAt, 0);
  }
}
