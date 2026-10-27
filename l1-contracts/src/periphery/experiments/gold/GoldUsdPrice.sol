// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20Metadata} from "@oz/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {GoldErrors} from "@periphery/experiments/gold/GoldErrors.sol";

contract GoldUsdPrice {
  uint8 public constant USD_DECIMALS = 18;

  address public immutable PORTAL;
  IERC20Metadata public immutable TOKEN;
  uint8 public immutable TOKEN_DECIMALS;
  AggregatorV3Interface public immutable PRICE_FEED;
  uint8 public immutable FEED_DECIMALS;
  uint256 public immutable MAX_PRICE_AGE;

  constructor(IOxidePortal _portal, AggregatorV3Interface _priceFeed, uint256 _maxPriceAge) {
    require(address(_portal).code.length > 0, GoldErrors.GoldUsdPrice__InvalidPortal());
    require(address(_priceFeed).code.length > 0, GoldErrors.GoldUsdPrice__FeedWithoutCode());
    require(_maxPriceAge > 0, GoldErrors.GoldUsdPrice__ZeroMaxPriceAge());
    uint8 feedDecimals = _priceFeed.decimals();
    require(feedDecimals <= USD_DECIMALS, GoldErrors.GoldUsdPrice__FeedDecimals(feedDecimals));
    IERC20Metadata token = IERC20Metadata(address(_portal.UNDERLYING()));
    PORTAL = address(_portal);
    TOKEN = token;
    TOKEN_DECIMALS = token.decimals();
    PRICE_FEED = _priceFeed;
    FEED_DECIMALS = feedDecimals;
    MAX_PRICE_AGE = _maxPriceAge;
  }

  function usdPerToken() public view returns (uint256 usd, uint256 updatedAt) {
    (, int256 answer,, uint256 updated,) = PRICE_FEED.latestRoundData();
    require(answer > 0, GoldErrors.GoldUsdPrice__InvalidAnswer(answer));
    require(
      updated <= block.timestamp && block.timestamp - updated <= MAX_PRICE_AGE,
      GoldErrors.GoldUsdPrice__StalePrice(updated)
    );
    return (uint256(answer) * 10 ** (USD_DECIMALS - FEED_DECIMALS), updated);
  }

  function usdValue(uint256 _amount) external view returns (uint256) {
    (uint256 usd,) = usdPerToken();
    return Math.mulDiv(_amount, usd, 10 ** TOKEN_DECIMALS);
  }
}
