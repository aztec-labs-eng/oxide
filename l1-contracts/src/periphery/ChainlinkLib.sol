// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

library ChainlinkLib {
  uint256 internal constant NO_PRICE = type(uint256).max;
  // solhint-disable-next-line oxide/no-comments
  /// @dev The update lands on chain some time after the heartbeat, so a valid answer can be older than the heartbeat.
  uint256 internal constant HEARTBEAT_GRACE = 5 minutes;

  // solhint-disable-next-line oxide/no-comments
  /// @notice The feed's answer in its own decimals, or `NO_PRICE` when the read reverts or the answer is invalid.
  function freshPrice(AggregatorV3Interface _feed, uint256 _heartbeat) internal view returns (uint256 price) {
    try _feed.latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
      if (answer <= 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > _heartbeat + HEARTBEAT_GRACE) {
        return NO_PRICE;
      }
      price = uint256(answer);
    } catch {
      return NO_PRICE;
    }
  }
}
