// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @title AggregatorV3Interface
/// @notice The part of a Chainlink price feed this repo reads: the latest answer and the scale it is reported in.
interface AggregatorV3Interface {
  /// @notice Number of decimal places `answer` is scaled by.
  function decimals() external view returns (uint8);

  /// @notice The feed's most recent answer.
  /// @return roundId Round the answer belongs to.
  /// @return answer The price, scaled by `decimals()`.
  /// @return startedAt Timestamp the round opened.
  /// @return updatedAt Timestamp the answer was written. Callers reject an answer older than their staleness bound.
  /// @return answeredInRound Round the answer was computed in.
  function latestRoundData()
    external
    view
    returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}
