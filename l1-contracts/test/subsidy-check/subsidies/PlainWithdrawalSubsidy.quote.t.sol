// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {Math} from "@oz/utils/math/Math.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {PlainWithdrawalSubsidy} from "@periphery/PlainWithdrawalSubsidy.sol";
import {FeedStub, PlainWithdrawalSubsidyHarness, PotToken} from "@test/subsidy-check/subsidies/SubsidyHarnesses.sol";
import {PlainWithdrawalSubsidySetup, SubsidyMath} from "@test/subsidy-check/subsidies/SubsidySetup.sol";

contract PlainWithdrawalSubsidyQuoteTest is PlainWithdrawalSubsidySetup {
  uint256 internal constant WAD = 1e18;
  uint256 internal constant GWEI = 1e9;
  uint256 internal constant MAX_COVER = 2 ** 24;
  uint256 internal constant MAX_USD_PER_ETH = 2 ** 40 - 1;
  uint256 internal constant SLACK = 2 ** 126;
  IExecutor.Flow internal constant WITHDRAWAL = IExecutor.Flow.Withdrawal;

  struct Corner {
    IExecutor.Flow flow;
    uint256 modeled;
    uint256 cover;
    uint256 start;
    uint256 baseFee;
    uint256 gasPrice;
    uint256 tokenPerEth;
    uint256 tip;
    uint256 cap;
  }

  function _flow(uint256 _choice) internal pure returns (IExecutor.Flow) {
    return IExecutor.Flow(_choice % 4);
  }

  function _price(IExecutor.Flow _f, uint256 _start, uint256 _maxSubsidy) internal {
    vm.prank(OWNER);
    subsidy.setFlowPricing(_f, PlainWithdrawalSubsidy.FlowPricing({startPriceWei: _start, maxSubsidy: _maxSubsidy}));
  }

  function _setUsdPerEth(uint256 _usdPerEth) internal returns (uint256 tokenPerEth) {
    feed.set(int256(_usdPerEth), block.timestamp);
    tokenPerEth = subsidy.exposedTokenWeiPerEth();
  }

  function _uncovered(Corner memory _c) internal pure returns (uint256) {
    uint256 above = _c.gasPrice > _c.start ? _c.gasPrice - _c.start : 0;
    return (_c.cover * Math.min(_c.gasPrice, _c.start) + (_c.cover - _c.modeled) * above) * _c.tokenPerEth;
  }

  function testFuzz_GivenAnyInput_ThenTheSubsidyPaysAtMostTheModeledGasAboveTheStartPrice(
    uint256 _flowChoice,
    uint256 _start,
    uint128 _maxSubsidy,
    uint256 _usdPerEth,
    uint256 _pot,
    uint256 _baseFee,
    uint256 _txGasPrice
  ) external {
    IExecutor.Flow f = _flow(_flowChoice);
    uint256 start = bound(_start, 0, type(uint64).max);
    uint256 pot = bound(_pot, 0, type(uint128).max);
    uint256 baseFee = bound(_baseFee, 0, type(uint64).max - SubsidyMath.MAX_PRIORITY_FEE_WEI);
    uint256 txGasPrice = bound(_txGasPrice, 0, type(uint64).max);
    uint256 tokenPerEth = _setUsdPerEth(bound(_usdPerEth, 0, MAX_USD_PER_ETH));
    _price(f, start, _maxSubsidy);
    _fundPot(pot);
    _setPrices(baseFee, txGasPrice);

    uint256 paid = subsidy.quoteSubsidy(f);

    uint256 price = SubsidyMath.pricedGasPrice(baseFee, txGasPrice);
    uint256 above = price > start ? price - start : 0;
    assertLe(paid * WAD, subsidy.modeledTxGas(f) * above * tokenPerEth, "the subsidy pays more than the modeled gas");
    assertLe(paid, _maxSubsidy, "the subsidy pays more than the cap");
    assertLe(paid, pot, "the subsidy pays more than the pot holds");
  }

  function test_GivenAPriceAboveTheStartPrice_ThenTheNoFarmingBoundIsReachedWithAPositivePayment() external {
    _price(WITHDRAWAL, GWEI, type(uint256).max);
    _setUsdPerEth(2000e8);
    _setPrices(2 * GWEI, 2 * GWEI);
    uint256 paid = subsidy.quoteSubsidy(WITHDRAWAL);
    assertGt(paid, 0, "the witness pays nothing");
    assertEq(paid * WAD, 125_000 * GWEI * 2000e18, "the modeled gas above the start price is paid exactly");
  }

  function testFuzz_GivenTheEnvelope_ThenTheTipAndTheSubsidyPayTheRequiredPayout(
    uint256 _flowChoice,
    uint256 _cover,
    uint256 _start,
    uint256 _baseFee,
    uint256 _tip,
    uint256 _usdPerEth,
    uint256[3] memory _slack
  ) external {
    Corner memory c;
    c.flow = _flow(_flowChoice);
    c.modeled = subsidy.modeledTxGas(c.flow);
    c.cover = bound(_cover, c.modeled, MAX_COVER);
    c.start = bound(_start, 0, type(uint64).max);
    (c.baseFee, c.gasPrice) = _boundGasPrices(_baseFee, _tip);
    c.tokenPerEth = _setUsdPerEth(bound(_usdPerEth, 1, MAX_USD_PER_ETH));
    c.tip = Math.ceilDiv(_uncovered(c) + WAD, WAD) + bound(_slack[0], 0, SLACK);
    uint256 required = SubsidyMath.required(c.cover, c.gasPrice, c.tokenPerEth);
    c.cap = (required > c.tip ? required - c.tip : 0) + bound(_slack[1], 0, SLACK);
    _price(c.flow, c.start, c.cap);
    _fundPot(c.cap + bound(_slack[2], 0, type(uint128).max));
    _setPrices(c.baseFee, c.gasPrice);

    uint256 paid = subsidy.quoteSubsidy(c.flow);

    assertGe(c.tip + paid, required, "inside the envelope the relayer is short of the required payout");
  }

  function test_GivenAMarginOnTheUncoveredCost_ThenThePayoutCanLandExactlyOnTheRequiredPayout() external {
    _price(WITHDRAWAL, 0, type(uint256).max);
    _setPrices(1, 1);
    uint256 tokenPerEth = _setUsdPerEth(99_999_900);
    assertEq(tokenPerEth, 0.999999e18, "the case needs a token price of 0.999999");
    uint256 paid = subsidy.quoteSubsidy(WITHDRAWAL);
    assertEq(paid, 124_999, "the modeled gas costs 124,999.875 token-wei, floored");
    assertEq(2 + paid, SubsidyMath.required(125_001, 1, tokenPerEth), "the payout must be exactly the required 125,001");
  }

  function testFuzz_GivenALiveCorner_ThenEveryLowerPriceAndEverySmallerTransactionIsLive(
    uint256 _flowChoice,
    uint256 _cover,
    uint256 _start,
    uint256 _baseFee,
    uint256 _tip,
    uint256 _usdPerEth,
    uint256[3] memory _slack,
    uint256[4] memory _lower
  ) external {
    Corner memory c;
    c.flow = _flow(_flowChoice);
    c.modeled = subsidy.modeledTxGas(c.flow);
    c.cover = bound(_cover, c.modeled, MAX_COVER);
    c.start = bound(_start, 0, type(uint64).max);
    (c.baseFee, c.gasPrice) = _boundGasPrices(_baseFee, _tip);
    uint256 usdPerEth = bound(_usdPerEth, 1, MAX_USD_PER_ETH);
    c.tokenPerEth = _setUsdPerEth(usdPerEth);
    {
      uint256 cornerRequired = SubsidyMath.required(c.cover, c.gasPrice, c.tokenPerEth) + 1;
      uint256 above = c.gasPrice > c.start ? c.gasPrice - c.start : 0;
      uint256 modeledCost = SubsidyMath.cost(c.modeled, above, c.tokenPerEth);
      c.tip = (cornerRequired > modeledCost ? cornerRequired - modeledCost : 0) + bound(_slack[0], 0, SLACK);
      c.cap = (cornerRequired > c.tip ? cornerRequired - c.tip : 0) + bound(_slack[1], 0, SLACK);
      _price(c.flow, c.start, c.cap);
      _fundPot(c.cap + bound(_slack[2], 0, type(uint128).max));
      _setPrices(c.baseFee, c.gasPrice);
      assertGe(c.tip + subsidy.quoteSubsidy(c.flow), cornerRequired, "the corner is not live with the margin");
    }

    uint256 gasPrice = bound(_lower[0], 1, c.gasPrice);
    uint256 tip = bound(_lower[1], 0, Math.min(gasPrice, SubsidyMath.MAX_PRIORITY_FEE_WEI));
    uint256 tokenPerEth = _setUsdPerEth(bound(_lower[2], 1, usdPerEth));
    uint256 cover = bound(_lower[3], c.modeled, c.cover);
    _setPrices(gasPrice - tip, gasPrice);

    uint256 paid = subsidy.quoteSubsidy(c.flow);

    assertGe(
      c.tip + paid,
      SubsidyMath.required(cover, gasPrice, tokenPerEth),
      "a withdrawal within the bounds at a lower price is not live"
    );
  }

  function test_GivenAPriceAtTheStartPrice_ThenTheSubsidyIsZero() external {
    _price(WITHDRAWAL, GWEI, type(uint256).max);
    _setUsdPerEth(2000e8);
    _setPrices(GWEI, GWEI);
    assertEq(subsidy.quoteSubsidy(WITHDRAWAL), 0, "the start price is not paid");
    _setPrices(GWEI + 1, GWEI + 1);
    assertEq(subsidy.quoteSubsidy(WITHDRAWAL), 250_000_000, "1 wei above the start price is paid");
  }

  function test_GivenAPriceAtTheStartPriceAndAFeedThatReverts_ThenTheSubsidyIsZeroWithoutAFeedRead() external {
    _price(WITHDRAWAL, GWEI, type(uint256).max);
    vm.mockCallRevert(address(feed), abi.encodeWithSelector(FeedStub.latestRoundData.selector), "");
    _setPrices(GWEI, GWEI);
    assertEq(subsidy.quoteSubsidy(WITHDRAWAL), 0, "the quote at the start price reads the feed");
    _setPrices(GWEI + 1, GWEI + 1);
    vm.expectRevert();
    subsidy.quoteSubsidy(WITHDRAWAL);
  }

  function test_GivenTheCapBinds_ThenTheSubsidyIsTheCap() external {
    _price(WITHDRAWAL, GWEI, 1e17);
    _setUsdPerEth(2000e8);
    _setPrices(2 * GWEI, 2 * GWEI);
    assertEq(subsidy.quoteSubsidy(WITHDRAWAL), 1e17, "the cap binds");
  }

  function test_GivenAPartlyFundedPot_ThenTheSubsidyIsThePot() external {
    _price(WITHDRAWAL, GWEI, type(uint256).max);
    _setUsdPerEth(2000e8);
    _setPrices(2 * GWEI, 2 * GWEI);
    _fundPot(2.5e17);
    assertEq(subsidy.quoteSubsidy(WITHDRAWAL), 2.5e17, "a pot that holds the quote pays the quote");
    _fundPot(1e17);
    assertEq(subsidy.quoteSubsidy(WITHDRAWAL), 1e17, "a partly funded pot pays the pot");
  }

  function test_GivenATipAboveTheCap_ThenTheGasPriceIsPricedAtTheBaseFeePlusTheCap() external {
    _price(WITHDRAWAL, GWEI, type(uint256).max);
    _setUsdPerEth(2000e8);
    _setPrices(2 * GWEI, 3 * GWEI);
    assertEq(subsidy.quoteSubsidy(WITHDRAWAL), 2.75e17, "a tip above 0.1 gwei is priced at 0.1 gwei");
    _setPrices(2 * GWEI, 2.1 gwei);
    assertEq(subsidy.quoteSubsidy(WITHDRAWAL), 2.75e17, "a tip of 0.1 gwei is priced");
  }

  function testFuzz_GivenAnyInputIncludingALargePayout_ThenTheSubsidyIsExactlyTheModeledGasAboveTheStartPrice(
    uint256 _flowChoice,
    uint256 _start,
    uint256 _maxSubsidy,
    uint128 _usdPerEth,
    uint256 _pot,
    uint256 _baseFee,
    uint256 _txGasPrice
  ) external {
    IExecutor.Flow f = _flow(_flowChoice);
    uint256 start = bound(_start, 0, type(uint64).max);
    uint256 pot = bound(_pot, 0, type(uint128).max);
    _setUsdPerEth(_usdPerEth);
    _price(f, start, _maxSubsidy);
    _fundPot(pot);
    _setPrices(
      bound(_baseFee, 0, type(uint64).max - SubsidyMath.MAX_PRIORITY_FEE_WEI), bound(_txGasPrice, 0, type(uint64).max)
    );

    uint256 paid = subsidy.quoteSubsidy(f);

    uint256 price = SubsidyMath.pricedGasPrice(block.basefee, tx.gasprice);
    uint256 quoted = price > start
      ? Math.mulDiv(subsidy.modeledTxGas(f) * (price - start), Math.mulDiv(_usdPerEth, WAD, 1e8), WAD)
      : 0;
    assertEq(
      paid,
      Math.min(Math.min(quoted, _maxSubsidy), pot),
      "the subsidy is not the modeled gas at the price above the start price, limited by the cap and the pot"
    );
  }

  function testFuzz_GivenATokenWithAnyDecimals_ThenTheTokenWeiPerEthScalesWithItsDecimals(
    uint256 _decimals,
    uint128 _usdPerEth
  ) external {
    uint8 decimals = uint8(bound(_decimals, 0, 36));
    (PlainWithdrawalSubsidyHarness other,) = _subsidyWithDecimals(decimals);
    feed.set(int256(uint256(_usdPerEth)), block.timestamp);
    assertEq(
      other.exposedTokenWeiPerEth(),
      Math.mulDiv(_usdPerEth, 10 ** decimals, 1e8),
      "the token wei per ETH does not scale with the decimals of the token"
    );
  }

  function test_GivenASixDecimalToken_ThenTheQuotePaysTheGasInTheUnitsOfTheToken() external {
    (PlainWithdrawalSubsidyHarness other, PotToken sixDecimals) = _subsidyWithDecimals(6);
    sixDecimals.set(address(other), type(uint128).max, 0);
    vm.prank(OWNER);
    other.setFlowPricing(
      WITHDRAWAL, PlainWithdrawalSubsidy.FlowPricing({startPriceWei: GWEI, maxSubsidy: type(uint256).max})
    );
    feed.set(2000e8, block.timestamp);
    _setPrices(2 * GWEI, 2 * GWEI);
    assertEq(
      other.quoteSubsidy(WITHDRAWAL),
      250_000,
      "125,000 modeled gas at 1 gwei above the start price and ETH at $2,000 is $0.25: 250,000 units"
    );
  }

  function testFuzz_Gap_OX1709_GivenTwoWithdrawalsInOneTransaction_ThenBothArePaid(
    uint256 _flowChoice,
    uint256 _start,
    uint256 _above,
    uint256 _maxSubsidy,
    uint256 _usdPerEth
  ) external {
    IExecutor.Flow f = _flow(_flowChoice);
    uint256 start = bound(_start, 0, 2 ** 32);
    uint256 gasPrice = start + bound(_above, 1, 2 ** 32);
    _price(f, start, bound(_maxSubsidy, 1, type(uint128).max));
    _setUsdPerEth(bound(_usdPerEth, 1e8, MAX_USD_PER_ETH));
    _setPrices(gasPrice, gasPrice);

    vm.prank(EXECUTOR);
    uint256 first = subsidy.paySubsidy(f, RELAYER);
    vm.prank(EXECUTOR);
    uint256 second = subsidy.paySubsidy(f, RELAYER);

    assertGt(first, 0, "the first withdrawal is not paid");
    assertEq(second, first, "OX-1709: a second withdrawal in the same transaction is no longer paid");
  }

  function _subsidyWithDecimals(uint8 _decimals)
    internal
    returns (PlainWithdrawalSubsidyHarness other, PotToken otherToken)
  {
    otherToken = new PotToken(_decimals);
    other = new PlainWithdrawalSubsidyHarness(OWNER, IERC20(address(otherToken)), EXECUTOR, feed);
  }
}
