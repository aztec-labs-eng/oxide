// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IFeeAssetPriced} from "@periphery/experiments/stake/interfaces/IFeeAssetPriced.sol";
import {IStakePriceOracle} from "@periphery/experiments/stake/interfaces/IStakePriceOracle.sol";
import {StakeErrors} from "@periphery/experiments/stake/StakeErrors.sol";

contract RollupPriceOracle is IStakePriceOracle {
  uint256 public constant ETH_PER_FEE_ASSET_PRECISION = 1e12;

  IFeeAssetPriced public immutable ROLLUP;
  AggregatorV3Interface public immutable ETH_USD_FEED;
  uint256 public immutable FEED_SCALE;
  uint256 public immutable MAX_FEED_AGE;

  constructor(IFeeAssetPriced _rollup, AggregatorV3Interface _ethUsdFeed, uint256 _maxFeedAge) {
    require(
      address(_rollup) != address(0) && address(_ethUsdFeed) != address(0), StakeErrors.RollupPriceOracle__ZeroAddress()
    );
    uint8 decimals = _ethUsdFeed.decimals();
    require(decimals <= 18, StakeErrors.RollupPriceOracle__FeedDecimals(decimals));
    ROLLUP = _rollup;
    ETH_USD_FEED = _ethUsdFeed;
    FEED_SCALE = 10 ** (18 - decimals);
    MAX_FEED_AGE = _maxFeedAge;
  }

  function assetToDai(uint256 _assets) external view returns (uint256) {
    uint256 wei_ = (_assets * ROLLUP.getEthPerFeeAsset()) / ETH_PER_FEE_ASSET_PRECISION;
    return (wei_ * _usdPerEth()) / 1e18;
  }

  function ethToDai(uint256 _wei) external view returns (uint256) {
    return (_wei * _usdPerEth()) / 1e18;
  }

  function _usdPerEth() private view returns (uint256) {
    (, int256 answer,, uint256 updatedAt,) = ETH_USD_FEED.latestRoundData();
    require(answer > 0, StakeErrors.RollupPriceOracle__BadAnswer(answer));
    require(block.timestamp - updatedAt <= MAX_FEED_AGE, StakeErrors.RollupPriceOracle__StaleFeed(updatedAt));
    return uint256(answer) * FEED_SCALE;
  }
}
