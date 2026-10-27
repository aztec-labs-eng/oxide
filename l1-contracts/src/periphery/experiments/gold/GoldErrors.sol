// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

library GoldErrors {
  error GoldUsdPrice__InvalidPortal();
  error GoldUsdPrice__FeedWithoutCode();
  error GoldUsdPrice__ZeroMaxPriceAge();
  error GoldUsdPrice__FeedDecimals(uint8 decimals);
  error GoldUsdPrice__InvalidAnswer(int256 answer);
  error GoldUsdPrice__StalePrice(uint256 updatedAt);
}
