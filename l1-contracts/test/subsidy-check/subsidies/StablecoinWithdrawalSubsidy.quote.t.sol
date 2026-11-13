// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {StablecoinWithdrawalSubsidy} from "@periphery/StablecoinWithdrawalSubsidy.sol";
import {EthUsdMinOutLib} from "@periphery/EthUsdMinOutLib.sol";
import {StablecoinWithdrawalSubsidyHarness, PotToken} from "@test/subsidy-check/subsidies/SubsidyHarnesses.sol";
import {StablecoinWithdrawalSubsidySetup, SubsidyMath} from "@test/subsidy-check/subsidies/SubsidySetup.sol";

contract StablecoinWithdrawalSubsidyQuoteTest is StablecoinWithdrawalSubsidySetup {
  uint256 internal constant WAD = 1e18;
  uint256 internal constant GWEI = 1e9;
  uint256 internal constant MAX_COVER = 2 ** 24;
  uint256 internal constant MAX_TOKEN_PER_ETH = 2 ** 96;
  uint256 internal constant SLACK = 2 ** 126;
  uint256 internal constant ETH_2000 = 2000e18;
  uint256 internal constant MAX_PRICE_AGE = EthUsdMinOutLib.MAX_PRICE_AGE;

  struct Corner {
    uint256 cover;
    uint256 priced;
    uint256 start;
    uint256 gasPrice;
    uint256 tokenPerEth;
  }

  function _uncovered(Corner memory _c) internal pure returns (uint256) {
    uint256 above = _c.gasPrice > _c.start ? _c.gasPrice - _c.start : 0;
    return (_c.cover * Math.min(_c.gasPrice, _c.start) + (_c.cover - _c.priced) * above) * _c.tokenPerEth;
  }

  function _smallestTip(Corner memory _c) internal pure returns (uint256) {
    return Math.ceilDiv(_uncovered(_c) + WAD, WAD);
  }

  function testFuzz_GivenAnyInput_ThenTheSubsidyIsAtMostTheGasAboveTheStartPriceTheCapAndThePot(
    uint256 _gas,
    uint256 _tokenPerEth,
    uint256 _start,
    uint128 _cap,
    uint256 _pot,
    uint256 _baseFee,
    uint256 _txGasPrice
  ) external {
    uint256 gas = bound(_gas, 0, 2 ** 32);
    uint256 tokenPerEth = bound(_tokenPerEth, 0, type(uint128).max);
    uint256 start = bound(_start, 0, type(uint64).max);
    uint256 pot = bound(_pot, 0, type(uint128).max);
    uint256 baseFee = bound(_baseFee, 0, type(uint64).max - SubsidyMath.MAX_PRIORITY_FEE_WEI);
    uint256 txGasPrice = bound(_txGasPrice, 0, type(uint64).max);
    _price(start, _cap);
    _fundPot(pot);
    _setPrices(baseFee, txGasPrice);

    uint256 paid = subsidy.exposedQuote(gas, tokenPerEth);

    uint256 price = SubsidyMath.pricedGasPrice(baseFee, txGasPrice);
    uint256 above = price > start ? price - start : 0;
    assertLe(paid, SubsidyMath.cost(gas, above, tokenPerEth), "the subsidy pays more than the gas above the start");
    assertLe(paid, _cap, "the subsidy pays more than the cap");
    assertLe(paid, pot, "the subsidy pays more than the pot holds");
  }

  function test_GivenAPriceAboveTheStartPrice_ThenTheNoFarmingBoundIsReachedWithAPositivePayment() external {
    _price(GWEI, type(uint256).max);
    _setPrices(2 * GWEI, 2 * GWEI);
    uint256 paid = subsidy.exposedQuote(125_000, ETH_2000);
    assertGt(paid, 0, "the witness pays nothing");
    assertEq(paid, 125_000 * GWEI * 2000, "the gas above the start price is paid exactly");
  }

  function testFuzz_GivenTheEnvelope_ThenTheTipAndTheSubsidyPayTheRequiredPayout(
    uint256 _cover,
    uint256 _priced,
    uint256 _start,
    uint256 _baseFee,
    uint256 _tip,
    uint256 _tokenPerEth,
    uint256[3] memory _slack
  ) external {
    Corner memory c;
    c.cover = bound(_cover, 1, MAX_COVER);
    c.priced = bound(_priced, 0, c.cover);
    c.start = bound(_start, 0, type(uint64).max);
    uint256 baseFee;
    (baseFee, c.gasPrice) = _boundGasPrices(_baseFee, _tip);
    c.tokenPerEth = bound(_tokenPerEth, 1, MAX_TOKEN_PER_ETH);
    uint256 tip = _smallestTip(c) + bound(_slack[0], 0, SLACK);
    uint256 required = SubsidyMath.required(c.cover, c.gasPrice, c.tokenPerEth);
    uint256 cap = (required > tip ? required - tip : 0) + bound(_slack[1], 0, SLACK);
    _price(c.start, cap);
    _fundPot(cap + bound(_slack[2], 0, type(uint128).max));
    _setPrices(baseFee, c.gasPrice);

    uint256 paid = subsidy.exposedQuote(c.priced, c.tokenPerEth);

    assertGe(tip + paid, required, "inside the envelope the relayer is short of the required payout");
  }

  function test_GivenAZeroTipAndAZeroStartPrice_ThenThePayoutLandsExactlyOnTheRequiredPayout() external {
    _price(0, type(uint256).max);
    _setPrices(GWEI, GWEI);
    uint256 required = SubsidyMath.required(100_000, GWEI, ETH_2000);
    assertEq(subsidy.exposedQuote(100_000, ETH_2000), required, "the subsidy alone pays the whole gas");
  }

  function test_GivenACapAtTheRequiredPayoutLessTheTip_ThenThePayoutLandsExactlyOnTheRequiredPayout() external {
    uint256 tip = 1e15;
    uint256 required = SubsidyMath.required(100_000, 2 * GWEI, ETH_2000);
    _price(0, required - tip);
    _setPrices(2 * GWEI, 2 * GWEI);
    assertGt(SubsidyMath.cost(100_000, 2 * GWEI, ETH_2000), required - tip, "the cap does not bind");
    assertEq(tip + subsidy.exposedQuote(100_000, ETH_2000), required, "the cap and the tip pay the gas exactly");
  }

  function testFuzz_GivenALiveCorner_ThenEveryLowerPriceAndEverySmallerTransactionIsLive(
    uint256 _coverBound,
    uint256 _unpricedBound,
    uint256 _start,
    uint256 _baseFee,
    uint256 _tip,
    uint256 _tokenPerEth,
    uint256[3] memory _slack,
    uint256[5] memory _lower
  ) external {
    Corner memory corner;
    corner.cover = bound(_coverBound, 1, MAX_COVER);
    corner.priced = corner.cover - bound(_unpricedBound, 0, corner.cover - 1);
    corner.start = bound(_start, 0, type(uint64).max);
    uint256 baseFee;
    (baseFee, corner.gasPrice) = _boundGasPrices(_baseFee, _tip);
    corner.tokenPerEth = bound(_tokenPerEth, 1, MAX_TOKEN_PER_ETH);
    uint256 tip = _smallestTip(corner) + 1 + bound(_slack[0], 0, SLACK);
    uint256 cornerRequired = SubsidyMath.required(corner.cover, corner.gasPrice, corner.tokenPerEth);
    uint256 cap = cornerRequired + 1 + bound(_slack[1], 0, SLACK);
    _price(corner.start, cap);
    _fundPot(cap + bound(_slack[2], 0, type(uint128).max));
    _setPrices(baseFee, corner.gasPrice);
    assertGe(
      tip + subsidy.exposedQuote(corner.priced, corner.tokenPerEth),
      cornerRequired + 1,
      "the corner is not live with the margin"
    );

    uint256 gasPrice = bound(_lower[0], 1, corner.gasPrice);
    uint256 priority = bound(_lower[1], 0, Math.min(gasPrice, SubsidyMath.MAX_PRIORITY_FEE_WEI));
    uint256 tokenPerEth = bound(_lower[2], 1, corner.tokenPerEth);
    uint256 cover = bound(_lower[3], 1, corner.cover);
    uint256 unpricedBound = corner.cover - corner.priced;
    uint256 priced = bound(_lower[4], cover > unpricedBound ? cover - unpricedBound : 0, cover);
    _setPrices(gasPrice - priority, gasPrice);

    assertGe(
      tip + subsidy.exposedQuote(priced, tokenPerEth),
      SubsidyMath.required(cover, gasPrice, tokenPerEth),
      "a withdrawal within the bounds at a lower price is not live"
    );
  }

  function test_GivenAPriceAtOrBelowTheStartPrice_ThenTheSubsidyIsZero() external {
    _price(2 * GWEI, type(uint256).max);
    _setPrices(2 * GWEI, 2 * GWEI);
    assertEq(subsidy.exposedQuote(125_000, ETH_2000), 0, "a price at the start price pays");
    _setPrices(GWEI, GWEI);
    assertEq(subsidy.exposedQuote(125_000, ETH_2000), 0, "a price below the start price pays");
    _setPrices(2 * GWEI, 2 * GWEI + 1);
    assertEq(subsidy.exposedQuote(125_000, ETH_2000), 125_000 * 2000, "one wei above the start price pays one wei");
  }

  function test_GivenNoPricedGasOrNoTokenPrice_ThenTheSubsidyIsZero() external {
    _price(0, type(uint256).max);
    _setPrices(GWEI, GWEI);
    assertEq(subsidy.exposedQuote(0, ETH_2000), 0, "no priced gas pays");
    assertEq(subsidy.exposedQuote(125_000, 0), 0, "no token price pays");
  }

  function test_GivenTheCapOrThePotBinds_ThenTheSubsidyIsClamped() external {
    _price(0, 2.5e14);
    _setPrices(GWEI, GWEI);
    assertEq(subsidy.exposedQuote(1000, ETH_2000), 2.5e14, "the cap binds");
    _price(0, type(uint256).max);
    _fundPot(2e15);
    assertEq(subsidy.exposedQuote(1000, ETH_2000), 2e15, "a pot that holds the quote pays the quote");
    _fundPot(1e15);
    assertEq(subsidy.exposedQuote(1000, ETH_2000), 1e15, "a partly funded pot pays the pot");
    _fundPot(0);
    assertEq(subsidy.exposedQuote(1000, ETH_2000), 0, "an empty pot pays nothing");
  }

  function test_GivenAFractionalGasCost_ThenItIsRoundedDown() external {
    _price(0, type(uint256).max);
    _setPrices(1, 1);
    assertEq(subsidy.exposedQuote(3, 0.5e18), 1, "1.5 token-wei of gas is paid as 1");
  }

  function test_GivenATipAboveTheCap_ThenTheGasPriceIsCappedAtTheBaseFeePlusTheCap() external {
    _setPrices(2 * GWEI, 3 * GWEI);
    assertEq(subsidy.exposedCappedGasPrice(), 2.1 gwei, "a tip above 0.1 gwei is priced at 0.1 gwei");
    _setPrices(2 * GWEI, 2.1 gwei);
    assertEq(subsidy.exposedCappedGasPrice(), 2.1 gwei, "a tip of 0.1 gwei is priced");
    _setPrices(2 * GWEI, 2.05 gwei);
    assertEq(subsidy.exposedCappedGasPrice(), 2.05 gwei, "a tip below 0.1 gwei is priced");
    _price(0, type(uint256).max);
    _setPrices(2 * GWEI, 3 * GWEI);
    assertEq(subsidy.exposedQuote(1000, ETH_2000), 1000 * 2.1 gwei * 2000, "the quote prices the capped gas price");
  }

  function testFuzz_GivenAnyInputIncludingALargePayout_ThenTheSubsidyIsExactlyTheGasAboveTheStartPrice(
    uint256 _gas,
    uint256 _tokenPerEth,
    uint256 _start,
    uint256 _cap,
    uint256 _pot,
    uint256 _baseFee,
    uint256 _txGasPrice
  ) external {
    uint256 gas = bound(_gas, 0, type(uint64).max);
    uint256 tokenPerEth = bound(_tokenPerEth, 0, type(uint128).max);
    uint256 start = bound(_start, 0, type(uint64).max);
    uint256 cap = bound(_cap, 0, type(uint256).max);
    uint256 pot = bound(_pot, 0, type(uint128).max);
    _price(start, cap);
    _fundPot(pot);
    _setPrices(
      bound(_baseFee, 0, type(uint64).max - SubsidyMath.MAX_PRIORITY_FEE_WEI), bound(_txGasPrice, 0, type(uint64).max)
    );

    uint256 paid = subsidy.exposedQuote(gas, tokenPerEth);

    uint256 price = SubsidyMath.pricedGasPrice(block.basefee, tx.gasprice);
    uint256 quoted = price > start ? SubsidyMath.cost(gas, price - start, tokenPerEth) : 0;
    assertEq(
      paid,
      Math.min(Math.min(quoted, cap), pot),
      "the subsidy is not the gas above the start price, limited by the cap and the pot"
    );
  }

  function testFuzz_GivenATokenWithAnyDecimals_ThenTheTokenWeiPerEthScalesWithItsDecimals(
    uint256 _decimals,
    uint128 _usdPerEth
  ) external {
    uint8 decimals = uint8(bound(_decimals, 0, 36));
    (StablecoinWithdrawalSubsidyHarness other,) = _subsidyWithDecimals(decimals);
    feed.set(int256(uint256(_usdPerEth)), block.timestamp);
    assertEq(
      other.exposedTokenWeiPerEth(),
      Math.mulDiv(_usdPerEth, 10 ** decimals, 1e8),
      "the token wei per ETH does not scale with the decimals of the token"
    );
  }

  function test_GivenASixDecimalToken_ThenTheQuotePaysTheGasInTheUnitsOfTheToken() external {
    (StablecoinWithdrawalSubsidyHarness other, PotToken sixDecimals) = _subsidyWithDecimals(6);
    sixDecimals.set(address(other), type(uint128).max, 1);
    vm.prank(OWNER);
    other.setPricing(StablecoinWithdrawalSubsidy.Pricing({startPriceWei: 0, maxSubsidy: type(uint256).max}));
    feed.set(2000e8, block.timestamp);
    _setPrices(GWEI, GWEI);
    assertEq(
      other.exposedQuote(125_000, other.exposedTokenWeiPerEth()),
      250_000,
      "125,000 gas at 1 gwei and ETH at $2,000 is $0.25: 250,000 units"
    );
  }

  function testFuzz_GivenAnyFeedRound_ThenThePriceIsReadOnlyWhileItIsFreshAndNotNegative(
    int128 _answer,
    uint256 _now,
    int256 _age
  ) external {
    uint256 nowTs = bound(_now, 2 * MAX_PRICE_AGE, type(uint64).max);
    int256 age = bound(_age, -int256(2 * MAX_PRICE_AGE), int256(2 * MAX_PRICE_AGE));
    uint256 updatedAt = uint256(int256(nowTs) - age);
    vm.warp(nowTs);
    feed.set(_answer, updatedAt);

    bool usable = _answer >= 0 && age >= 0 && uint256(age) <= MAX_PRICE_AGE;
    assertEq(
      subsidy.exposedTokenWeiPerEth(),
      usable ? uint256(int256(_answer)) * 1e10 : 0,
      "the subsidy reads a feed answer that is negative, dated ahead or older than the max age"
    );
  }

  function test_GivenAFeedAtTheMaxAge_ThenTheQuoteIsPriced() external {
    _feedAtAge(int256(MAX_PRICE_AGE), 2000e8);
    assertEq(subsidy.exposedTokenWeiPerEth(), ETH_2000, "a feed at the max age is not read");
  }

  function test_GivenAFeedOneSecondPastTheMaxAge_ThenTheQuoteIsZero() external {
    _feedAtAge(int256(MAX_PRICE_AGE) + 1, 2000e8);
    assertEq(subsidy.exposedTokenWeiPerEth(), 0, "a stale feed is read");
  }

  function test_GivenAFeedDatedOneSecondAhead_ThenTheQuoteIsZero() external {
    _feedAtAge(-1, 2000e8);
    assertEq(subsidy.exposedTokenWeiPerEth(), 0, "a feed dated ahead is read");
  }

  function test_GivenAZeroFeedAnswer_ThenTheQuoteIsZero() external {
    _feedAtAge(0, 0);
    assertEq(subsidy.exposedTokenWeiPerEth(), 0, "a zero feed answer prices gas");
  }

  function test_GivenANegativeFeedAnswer_ThenTheQuoteIsZero() external {
    _feedAtAge(0, -1);
    assertEq(subsidy.exposedTokenWeiPerEth(), 0, "a negative feed answer is read");
  }

  function _feedAtAge(int256 _age, int256 _answer) internal {
    uint256 nowTs = 10 * MAX_PRICE_AGE;
    vm.warp(nowTs);
    feed.set(_answer, uint256(int256(nowTs) - _age));
  }

  function _subsidyWithDecimals(uint8 _decimals)
    internal
    returns (StablecoinWithdrawalSubsidyHarness other, PotToken otherToken)
  {
    otherToken = new PotToken(_decimals);
    other = new StablecoinWithdrawalSubsidyHarness(OWNER, IERC20(address(otherToken)), PORTAL, EXIT_EXECUTOR, feed);
  }
}
