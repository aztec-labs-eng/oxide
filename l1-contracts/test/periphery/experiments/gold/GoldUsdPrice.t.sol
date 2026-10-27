// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {GoldUsdPrice} from "@periphery/experiments/gold/GoldUsdPrice.sol";
import {GoldErrors} from "@periphery/experiments/gold/GoldErrors.sol";
import {MintableToken} from "@test/mocks/MintableToken.sol";
import {MockPortal} from "@test/mocks/MockPortal.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

contract GoldUsdPriceTest is Test {
  uint256 internal constant MAX_PRICE_AGE = 4 days;
  int256 internal constant XAU_USD = 401_058_000_000;

  MintableToken internal xaut;
  MockPortal internal portal;
  MockV3Aggregator internal feed;
  GoldUsdPrice internal price;

  function setUp() external {
    vm.warp(30 days);
    xaut = new MintableToken("Tether Gold", "XAUt", 6);
    portal = new MockPortal(IERC20(address(xaut)), 1);
    feed = new MockV3Aggregator(8, XAU_USD);
    price = new GoldUsdPrice(IOxidePortal(address(portal)), AggregatorV3Interface(address(feed)), MAX_PRICE_AGE);
  }

  function test_GivenThePrice_ThenItNamesThePortalItsTokenAndItsFeed() external view {
    assertEq(price.PORTAL(), address(portal));
    assertEq(address(price.TOKEN()), address(xaut));
    assertEq(price.TOKEN_DECIMALS(), 6);
    assertEq(address(price.PRICE_FEED()), address(feed));
    assertEq(price.FEED_DECIMALS(), 8);
    assertEq(price.MAX_PRICE_AGE(), MAX_PRICE_AGE);
  }

  function test_GivenAFreshAnswer_ThenItPricesOneWholeTokenInUsdWith18Decimals() external view {
    (uint256 usd, uint256 updatedAt) = price.usdPerToken();
    assertEq(usd, 4010.58e18);
    assertEq(updatedAt, block.timestamp);
  }

  function test_GivenAnAmount_ThenItValuesTheAmountInTokenBaseUnits() external view {
    assertEq(price.usdValue(1e6), 4010.58e18);
    assertEq(price.usdValue(25), 0.1002645e18);
    assertEq(price.usdValue(0), 0);
  }

  function test_GivenAnAnswerAsOldAsTheMaxAge_ThenItStillPrices() external {
    feed.setUpdatedAt(block.timestamp - MAX_PRICE_AGE);
    (uint256 usd,) = price.usdPerToken();
    assertEq(usd, 4010.58e18);
  }

  function test_GivenAnAnswerOlderThanTheMaxAge_ThenItReverts() external {
    uint256 updatedAt = block.timestamp - MAX_PRICE_AGE - 1;
    feed.setUpdatedAt(updatedAt);
    vm.expectRevert(abi.encodeWithSelector(GoldErrors.GoldUsdPrice__StalePrice.selector, updatedAt));
    price.usdPerToken();
  }

  function test_GivenAnAnswerFromTheFuture_ThenItReverts() external {
    uint256 updatedAt = block.timestamp + 1;
    feed.setUpdatedAt(updatedAt);
    vm.expectRevert(abi.encodeWithSelector(GoldErrors.GoldUsdPrice__StalePrice.selector, updatedAt));
    price.usdValue(1e6);
  }

  function test_GivenANonPositiveAnswer_ThenItReverts() external {
    feed.setAnswer(0);
    vm.expectRevert(abi.encodeWithSelector(GoldErrors.GoldUsdPrice__InvalidAnswer.selector, int256(0)));
    price.usdPerToken();
    feed.setAnswer(-1);
    vm.expectRevert(abi.encodeWithSelector(GoldErrors.GoldUsdPrice__InvalidAnswer.selector, int256(-1)));
    price.usdPerToken();
  }

  function test_GivenAPortalWithoutCode_ThenTheConstructorReverts() external {
    vm.expectRevert(GoldErrors.GoldUsdPrice__InvalidPortal.selector);
    new GoldUsdPrice(IOxidePortal(address(0xdead)), AggregatorV3Interface(address(feed)), MAX_PRICE_AGE);
  }

  function test_GivenAFeedWithoutCode_ThenTheConstructorReverts() external {
    vm.expectRevert(GoldErrors.GoldUsdPrice__FeedWithoutCode.selector);
    new GoldUsdPrice(IOxidePortal(address(portal)), AggregatorV3Interface(address(0xdead)), MAX_PRICE_AGE);
  }

  function test_GivenAZeroMaxAge_ThenTheConstructorReverts() external {
    vm.expectRevert(GoldErrors.GoldUsdPrice__ZeroMaxPriceAge.selector);
    new GoldUsdPrice(IOxidePortal(address(portal)), AggregatorV3Interface(address(feed)), 0);
  }

  function test_GivenAFeedWithMoreThan18Decimals_ThenTheConstructorReverts() external {
    MockV3Aggregator wide = new MockV3Aggregator(19, 1);
    vm.expectRevert(abi.encodeWithSelector(GoldErrors.GoldUsdPrice__FeedDecimals.selector, uint8(19)));
    new GoldUsdPrice(IOxidePortal(address(portal)), AggregatorV3Interface(address(wide)), MAX_PRICE_AGE);
  }
}
