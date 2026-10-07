// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Ownable} from "@oz/access/Ownable.sol";

import {IExecutor} from "@core/interfaces/IExecutor.sol";
import {PlainWithdrawalSubsidy} from "@periphery/PlainWithdrawalSubsidy.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {EthUsdMinOutLib} from "@periphery/EthUsdMinOutLib.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

contract PlainWithdrawalSubsidyTest is OxidePortalBase {
  PlainWithdrawalSubsidy internal fm;
  MockV3Aggregator internal priceFeed;

  uint256 internal constant START_WEI = 2 gwei;
  uint256 internal constant GAS_PRICE_WEI = 10 gwei;
  uint256 internal constant EXCESS_WEI = GAS_PRICE_WEI - START_WEI;

  uint256 internal constant TOKEN_WEI_PER_ETH = 3000e18;

  uint256 internal constant UNBOUND_CAP = 1000 ether;

  uint256 internal constant GAS = 250_000;

  IExecutor.Flow internal constant WITHDRAWAL = IExecutor.Flow.Withdrawal;
  IExecutor.Flow internal constant NOTES_REFUND = IExecutor.Flow.FrozenNotesRefund;

  address internal constant EXECUTOR = address(0xE5EC);
  uint256 internal constant EXECUTOR_FEE = 0.1 ether;
  address internal constant OTHER_EXECUTOR = address(0xBAD);
  address internal constant TIP_RECIPIENT = address(0x71B);

  event ExtraOperationExecutorSet(address indexed executor, bool accepted);

  function setUp() public virtual override {
    super.setUp();
    priceFeed = new MockV3Aggregator(8, 3000e8);
    fm = new PlainWithdrawalSubsidy(
      OWNER,
      underlying,
      address(portal),
      EXECUTOR,
      EXECUTOR_FEE,
      _operationExecutorCodeHash(),
      AggregatorV3Interface(address(priceFeed))
    );
    underlying.mint(address(fm), 1_000_000 ether);
  }

  function test_GivenConstructed_ThenImmutablesAreWired() external view {
    assertEq(fm.PORTAL(), address(portal));
    assertEq(fm.EXECUTOR(), EXECUTOR);
    assertEq(fm.EXECUTOR_FEE(), EXECUTOR_FEE);
    assertEq(fm.OPERATION_EXECUTOR_CODEHASH(), address(operationExecutor).codehash);
    assertEq(address(fm.TOKEN()), address(underlying));
    assertEq(fm.TOKEN_DECIMALS(), 18);
    assertEq(address(fm.PRICE_FEED()), address(priceFeed));
    assertEq(fm.owner(), OWNER);
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new PlainWithdrawalSubsidy(
      address(0),
      underlying,
      address(portal),
      EXECUTOR,
      EXECUTOR_FEE,
      _operationExecutorCodeHash(),
      AggregatorV3Interface(address(priceFeed))
    );
  }

  function test_GivenFeedWithoutCode_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.PlainWithdrawalSubsidy__FeedWithoutCode.selector);
    new PlainWithdrawalSubsidy(
      OWNER,
      underlying,
      address(portal),
      EXECUTOR,
      EXECUTOR_FEE,
      _operationExecutorCodeHash(),
      AggregatorV3Interface(address(0xFEED))
    );
  }

  function test_GivenZeroExecutor_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.PlainWithdrawalSubsidy__ZeroExecutor.selector);
    new PlainWithdrawalSubsidy(
      OWNER,
      underlying,
      address(portal),
      address(0),
      EXECUTOR_FEE,
      _operationExecutorCodeHash(),
      AggregatorV3Interface(address(priceFeed))
    );
  }

  function test_GivenNonOwner_WhenSetFlowPricing_ThenReverts() external {
    PlainWithdrawalSubsidy.FlowPricing memory p;
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.setFlowPricing(WITHDRAWAL, p);
  }

  function test_GivenOwner_WhenSetFlowPricing_ThenRoundTrips() external {
    _setFlowPricing(WITHDRAWAL, 2 gwei, 60 ether);

    (uint256 startPriceWei, uint256 maxSubsidy) = fm.$flowPricing(WITHDRAWAL);
    assertEq(startPriceWei, 2 gwei);
    assertEq(maxSubsidy, 60 ether);
  }

  function test_GivenNonOwner_WhenSetExtraOperationExecutor_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.setExtraOperationExecutor(OTHER_EXECUTOR, true);
  }

  function test_GivenOwner_WhenSetExtraOperationExecutor_ThenTheSetChangesAndEmits() external {
    vm.expectEmit(true, false, false, true, address(fm));
    emit ExtraOperationExecutorSet(OTHER_EXECUTOR, true);
    vm.prank(OWNER);
    fm.setExtraOperationExecutor(OTHER_EXECUTOR, true);
    assertTrue(fm.$extraOperationExecutors(OTHER_EXECUTOR));

    vm.expectEmit(true, false, false, true, address(fm));
    emit ExtraOperationExecutorSet(OTHER_EXECUTOR, false);
    vm.prank(OWNER);
    fm.setExtraOperationExecutor(OTHER_EXECUTOR, false);
    assertFalse(fm.$extraOperationExecutors(OTHER_EXECUTOR));
  }

  function test_GivenAFlow_ThenItsGasCeilingIsTheConstantForThatFlow() external view {
    assertEq(fm.exitGasCeiling(IExecutor.Flow.Withdrawal), fm.WITHDRAWAL_GAS_CEILING());
    assertEq(fm.exitGasCeiling(IExecutor.Flow.FrozenNotesRefund), fm.FROZEN_NOTES_REFUND_GAS_CEILING());
    assertEq(fm.exitGasCeiling(IExecutor.Flow.FrozenDepositRefund), fm.FROZEN_DEPOSIT_REFUND_GAS_CEILING());
    assertEq(fm.exitGasCeiling(IExecutor.Flow.UnprocessedDepositRefund), fm.UNPROCESSED_DEPOSIT_REFUND_GAS_CEILING());
  }

  function test_GivenOneFlowPriced_ThenTheOtherFlowsStayUnpriced() external {
    _setFlowPricing(WITHDRAWAL, START_WEI, UNBOUND_CAP);
    _setGasPrice(GAS_PRICE_WEI);

    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), _priced(GAS, EXCESS_WEI));
    assertEq(fm.quoteSubsidy(NOTES_REFUND, GAS), 0);
  }

  function test_GivenTwoPricedFlows_ThenEachQuotesItsOwnStartPrice() external {
    _setFlowPricing(WITHDRAWAL, START_WEI, UNBOUND_CAP);
    _setFlowPricing(NOTES_REFUND, START_WEI / 2, UNBOUND_CAP);
    _setGasPrice(GAS_PRICE_WEI);

    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), _priced(GAS, GAS_PRICE_WEI - START_WEI));
    assertEq(fm.quoteSubsidy(NOTES_REFUND, GAS), _priced(GAS, GAS_PRICE_WEI - START_WEI / 2));
  }

  function test_GivenNonOwner_WhenDefund_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.defund();
  }

  function test_GivenOwner_WhenDefund_ThenSweepsFullBalanceToOwner() external {
    uint256 reserve = underlying.balanceOf(address(fm));
    assertGt(reserve, 0, "the withdrawal subsidy should start funded");
    uint256 ownerBefore = underlying.balanceOf(OWNER);

    vm.prank(OWNER);
    fm.defund();

    assertEq(underlying.balanceOf(address(fm)), 0, "reserve drained");
    assertEq(underlying.balanceOf(OWNER), ownerBefore + reserve, "reserve moved to owner");
  }

  function test_GivenEmptyReserve_WhenDefund_ThenNoop() external {
    vm.prank(OWNER);
    fm.defund();
    uint256 ownerBefore = underlying.balanceOf(OWNER);

    vm.prank(OWNER);
    fm.defund();

    assertEq(underlying.balanceOf(address(fm)), 0);
    assertEq(underlying.balanceOf(OWNER), ownerBefore);
  }

  function test_GivenZeroPricing_ThenQuoteIsZero() external {
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), 0);
  }

  function test_GivenGasPriceBelowKickIn_ThenZero() external {
    _setPricing(START_WEI);
    _setGasPrice(START_WEI - 1);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), 0);
  }

  function test_GivenGasPriceAtKickIn_ThenZero() external {
    _setPricing(START_WEI);
    _setGasPrice(START_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), 0);
  }

  function test_GivenGasPriceAboveKickIn_ThenPricesOnlyTheExcess() external {
    _setPricing(START_WEI);

    _setGasPrice(START_WEI + 1 gwei);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), _priced(GAS, 1 gwei));

    _setGasPrice(START_WEI + 2 gwei);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), _priced(GAS, 2 gwei));
  }

  function test_GivenMoreGas_ThenTheQuoteGrowsWithIt() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, 2 * GAS), 2 * fm.quoteSubsidy(WITHDRAWAL, GAS));
  }

  function test_GivenGasCostAboveTheCap_ThenClampedAtTheCap() external {
    uint256 cap = 1 ether;
    _setPricingFull(START_WEI, cap);
    _setGasPrice(50 gwei);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), cap);
  }

  function test_GivenEthPriceDoubles_ThenAnUncappedQuoteDoubles() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 atThreeThousand = fm.quoteSubsidy(WITHDRAWAL, GAS);

    priceFeed.setAnswer(6000e8);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), 2 * atThreeThousand);
  }

  function test_GivenEthPriceDoubles_ThenACappedQuoteDoesNotMove() external {
    uint256 cap = 1 ether;
    _setPricingFull(START_WEI, cap);
    _setGasPrice(50 gwei);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), cap);

    priceFeed.setAnswer(6000e8);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), cap);
  }

  function test_GivenZeroCap_ThenZero() external {
    _setPricingFull(START_WEI, 0);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), 0);
  }

  function test_GivenInsufficientBudget_ThenZero() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    deal(address(underlying), address(fm), 0);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), 0);
  }

  function test_GivenTipUnderThePriorityCap_ThenPricedAtTxGasPrice() external {
    _setPricing(START_WEI);
    uint256 tip = OxideConstants.MAX_PRIORITY_FEE_WEI / 2;
    vm.fee(START_WEI + 1 gwei);
    vm.txGasPrice(START_WEI + 1 gwei + tip);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), _priced(GAS, 1 gwei + tip));
  }

  function test_GivenTipAboveMaxPriorityFee_ThenPricedAtBasefeePlusMaxPriorityFee() external {
    _setPricing(START_WEI);
    vm.fee(START_WEI + 1 gwei);
    vm.txGasPrice(START_WEI + 1 gwei + 5 gwei);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), _priced(GAS, 1 gwei + OxideConstants.MAX_PRIORITY_FEE_WEI));
  }

  function test_GivenZeroFeedPrice_ThenZero() external {
    MockV3Aggregator zeroFeed = new MockV3Aggregator(8, 0);
    PlainWithdrawalSubsidy zfm = new PlainWithdrawalSubsidy(
      OWNER,
      underlying,
      address(portal),
      EXECUTOR,
      EXECUTOR_FEE,
      _operationExecutorCodeHash(),
      AggregatorV3Interface(address(zeroFeed))
    );
    underlying.mint(address(zfm), 1_000_000 ether);
    vm.prank(OWNER);
    zfm.setFlowPricing(
      WITHDRAWAL, PlainWithdrawalSubsidy.FlowPricing({startPriceWei: START_WEI, maxSubsidy: UNBOUND_CAP})
    );
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(zfm.quoteSubsidy(WITHDRAWAL, GAS), 0);
  }

  function test_GivenNegativeFeedPrice_WhenQuoted_ThenZero() external {
    _setPricing(START_WEI);
    priceFeed.setAnswer(-1);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), 0);
  }

  function test_GivenStaleFeed_WhenQuoted_ThenZero() external {
    _setPricing(START_WEI);
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp - (EthUsdMinOutLib.MAX_PRICE_AGE + 1));
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), 0);
  }

  function test_GivenAFeedDatedAhead_WhenQuoted_ThenZero() external {
    _setPricing(START_WEI);
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp + 1);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), 0);
  }

  function test_GivenFeedExactlyAtMaxAge_WhenQuoted_ThenPricedAtFeedRate() external {
    _setPricing(START_WEI);
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp - EthUsdMinOutLib.MAX_PRICE_AGE);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), _priced(GAS, EXCESS_WEI));
  }

  function test_GivenFeedJustPastItsHeartbeat_WhenQuoted_ThenPricedAtFeedRate() external {
    _setPricing(START_WEI);
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp - (1 hours + 1));
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL, GAS), _priced(GAS, EXCESS_WEI));
  }

  function test_GivenFeedDecimalsPastThePowerOfTen_WhenQuoted_ThenZero() external {
    MockV3Aggregator wideFeed = new MockV3Aggregator(78, 3000e8);
    PlainWithdrawalSubsidy wfm = new PlainWithdrawalSubsidy(
      OWNER,
      underlying,
      address(portal),
      EXECUTOR,
      EXECUTOR_FEE,
      _operationExecutorCodeHash(),
      AggregatorV3Interface(address(wideFeed))
    );
    underlying.mint(address(wfm), 1_000_000 ether);
    vm.prank(OWNER);
    wfm.setFlowPricing(
      WITHDRAWAL, PlainWithdrawalSubsidy.FlowPricing({startPriceWei: START_WEI, maxSubsidy: UNBOUND_CAP})
    );
    _setGasPrice(GAS_PRICE_WEI);

    assertEq(wfm.quoteSubsidy(WITHDRAWAL, GAS), 0);
  }

  function test_GivenAnotherCaller_WhenPaySubsidy_ThenReverts() external {
    vm.prank(OTHER_EXECUTOR);
    vm.expectRevert(Errors.PlainWithdrawalSubsidy__UnauthorizedExecutor.selector);
    fm.paySubsidy(WITHDRAWAL, TIP_RECIPIENT);
  }

  function test_GivenZeroTipRecipient_WhenPaySubsidy_ThenReverts() external {
    vm.prank(EXECUTOR);
    vm.expectRevert(Errors.PlainWithdrawalSubsidy__ZeroTipRecipient.selector);
    fm.paySubsidy(WITHDRAWAL, address(0));
  }

  function test_GivenNoRelayIsRunning_WhenPaySubsidy_ThenPaysNothing() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 potBefore = underlying.balanceOf(address(fm));

    vm.prank(EXECUTOR);
    assertEq(fm.paySubsidy(WITHDRAWAL, address(operationExecutor)), 0, "a call outside a relay is not paid");
    vm.prank(EXECUTOR);
    assertEq(fm.paySubsidy(NOTES_REFUND, TIP_RECIPIENT), 0, "a refund outside a relay is not paid");

    assertEq(underlying.balanceOf(address(fm)), potBefore, "the pot must be untouched");
  }

  function _operationExecutorCodeHash() internal view returns (bytes32) {
    return address(operationExecutor).codehash;
  }

  function _priced(uint256 _gas, uint256 _gasPriceExcess) internal pure returns (uint256) {
    return (_gas * _gasPriceExcess * TOKEN_WEI_PER_ETH) / 1e18;
  }

  function _setPricing(uint256 _startPriceWei) internal {
    _setPricingFull(_startPriceWei, UNBOUND_CAP);
  }

  function _setPricingFull(uint256 _startPriceWei, uint256 _cap) internal {
    _setFlowPricing(WITHDRAWAL, _startPriceWei, _cap);
  }

  function _setFlowPricing(IExecutor.Flow _flow, uint256 _startPriceWei, uint256 _maxSubsidy) internal {
    vm.prank(OWNER);
    fm.setFlowPricing(
      _flow, PlainWithdrawalSubsidy.FlowPricing({startPriceWei: _startPriceWei, maxSubsidy: _maxSubsidy})
    );
  }

  function _setGasPrice(uint256 _gasPriceWei) internal {
    vm.fee(_gasPriceWei);
    vm.txGasPrice(_gasPriceWei);
  }
}
