// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {IWithdrawalExecutor} from "@core/interfaces/IWithdrawalExecutor.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

contract WithdrawalSubsidyManagerTest is OxidePortalBase {
  WithdrawalSubsidyManager internal fm;
  MockV3Aggregator internal priceFeed;

  uint256 internal constant START_WEI = 2 gwei;
  uint256 internal constant GAS_PRICE_WEI = 10 gwei;
  uint256 internal constant EXCESS_WEI = GAS_PRICE_WEI - START_WEI;

  uint256 internal constant TOKEN_WEI_PER_ETH = 3000e18;

  uint256 internal constant UNBOUND_CAP = 1000 ether;
  uint256 internal constant SUBSIDY_OFF_WEI = type(uint256).max;

  uint256 internal constant MODELED_GAS = 300_000;
  uint256 internal constant REFUND_MODELED_GAS = 500_000;

  uint256 internal constant SUBSIDY_PER_PROVER_CLAIM = 0.05 ether;

  IWithdrawalExecutor.Flow internal constant WITHDRAWAL = IWithdrawalExecutor.Flow.Withdrawal;
  IWithdrawalExecutor.Flow internal constant NOTES_REFUND = IWithdrawalExecutor.Flow.FrozenNotesRefund;

  address internal constant EXECUTOR = address(0xE5EC);
  address internal constant TIP_RECIPIENT = address(0x71B);

  function setUp() public virtual override {
    super.setUp();
    priceFeed = new MockV3Aggregator(8, 3000e8);
    fm = new WithdrawalSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(priceFeed)));
    underlying.mint(address(fm), 1_000_000 ether);
  }

  function test_GivenConstructed_ThenImmutablesDerivedFromPortal() external view {
    assertEq(fm.PORTAL(), address(portal));
    assertEq(address(fm.TOKEN()), address(underlying));
    assertEq(fm.TOKEN_DECIMALS(), 18);
    assertEq(address(fm.PRICE_FEED()), address(priceFeed));
    assertEq(fm.owner(), OWNER);
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new WithdrawalSubsidyManager(address(0), address(portal), AggregatorV3Interface(address(priceFeed)));
  }

  function test_GivenFeedWithoutCode_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.WithdrawalSubsidyManager__FeedWithoutCode.selector);
    new WithdrawalSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(0xFEED)));
  }

  function test_GivenNonOwner_WhenSetFlowPricing_ThenReverts() external {
    WithdrawalSubsidyManager.FlowPricing memory p;
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.setFlowPricing(WITHDRAWAL, p);
  }

  function test_GivenOwner_WhenSetFlowPricing_ThenRoundTrips() external {
    _setFlowPricing(WITHDRAWAL, 2 gwei, MODELED_GAS, 60 ether);

    (uint256 startPriceWei, uint256 modeledGas, uint256 maxSubsidy) = fm.$flowPricing(WITHDRAWAL);
    assertEq(startPriceWei, 2 gwei);
    assertEq(modeledGas, MODELED_GAS);
    assertEq(maxSubsidy, 60 ether);
  }

  function test_GivenOneFlowPriced_ThenTheOtherFlowsStayUnpriced() external {
    _setFlowPricing(WITHDRAWAL, START_WEI, MODELED_GAS, UNBOUND_CAP);
    _setGasPrice(GAS_PRICE_WEI);

    assertGt(fm.quoteSubsidy(WITHDRAWAL), 0);
    assertEq(fm.quoteSubsidy(NOTES_REFUND), 0);
  }

  function test_GivenPerFlowPricing_ThenEachFlowQuotesItsOwnModel() external {
    _setFlowPricing(WITHDRAWAL, START_WEI, MODELED_GAS, UNBOUND_CAP);
    _setFlowPricing(NOTES_REFUND, START_WEI, REFUND_MODELED_GAS, UNBOUND_CAP);
    _setGasPrice(GAS_PRICE_WEI);

    assertEq(fm.quoteSubsidy(WITHDRAWAL), _priced(MODELED_GAS + fm.TX_OVERHEAD_GAS()));
    assertEq(fm.quoteSubsidy(NOTES_REFUND), _priced(REFUND_MODELED_GAS + fm.TX_OVERHEAD_GAS()));
  }

  function test_GivenNonOwner_WhenSetProverClaimSubsidy_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.setProverClaimSubsidy(1 ether);
  }

  function test_GivenNonOwner_WhenSetExecutorAllowed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.setExecutorAllowed(EXECUTOR, true);
  }

  function test_GivenOwner_WhenSetExecutorAllowed_ThenRoundTrips() external {
    assertFalse(fm.$allowedExecutors(EXECUTOR));
    _allowExecutor(EXECUTOR);
    assertTrue(fm.$allowedExecutors(EXECUTOR));

    vm.prank(OWNER);
    fm.setExecutorAllowed(EXECUTOR, false);
    assertFalse(fm.$allowedExecutors(EXECUTOR));
  }

  function test_GivenNonOwner_WhenDefund_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    fm.defund();
  }

  function test_GivenOwner_WhenDefund_ThenSweepsFullBalanceToOwner() external {
    uint256 reserve = underlying.balanceOf(address(fm));
    assertGt(reserve, 0, "manager should start funded");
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
    assertEq(fm.quoteSubsidy(WITHDRAWAL), 0);
  }

  function test_GivenModeledGasAndOverhead_ThenSummedIntoOneQuote() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), _priced(MODELED_GAS + fm.TX_OVERHEAD_GAS()));
  }

  function test_GivenGasPriceBelowKickIn_ThenZero() external {
    _setPricing(START_WEI);
    _setGasPrice(START_WEI - 1);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), 0);
  }

  function test_GivenGasPriceAtKickIn_ThenZero() external {
    _setPricing(START_WEI);
    _setGasPrice(START_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), 0);
  }

  function test_GivenGasPriceAboveKickIn_ThenPricesOnlyTheExcess() external {
    _setPricing(START_WEI);
    uint256 modeledGas = MODELED_GAS + fm.TX_OVERHEAD_GAS();

    _setGasPrice(START_WEI + 1 gwei);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), modeledGas * 1 gwei * TOKEN_WEI_PER_ETH / 1e18);

    _setGasPrice(START_WEI + 2 gwei);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), modeledGas * 2 gwei * TOKEN_WEI_PER_ETH / 1e18);
  }

  function test_GivenGasCostAboveTheCap_ThenClampedAtTheCap() external {
    uint256 cap = 1 ether;
    _setPricingFull(START_WEI, cap);
    _setGasPrice(50 gwei);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), cap);
  }

  function test_GivenGasCostBelowTheCap_ThenPricedAtTheExcess() external {
    _setPricing(START_WEI);
    _setGasPrice(START_WEI + 3 gwei);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), (MODELED_GAS + fm.TX_OVERHEAD_GAS()) * 3 gwei * TOKEN_WEI_PER_ETH / 1e18);
  }

  function test_GivenEthPriceDoubles_ThenAnUncappedQuoteDoubles() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 atThreeThousand = fm.quoteSubsidy(WITHDRAWAL);

    priceFeed.setAnswer(6000e8);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), 2 * atThreeThousand);
  }

  function test_GivenEthPriceDoubles_ThenACappedQuoteDoesNotMove() external {
    uint256 cap = 1 ether;
    _setPricingFull(START_WEI, cap);
    _setGasPrice(50 gwei);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), cap);

    priceFeed.setAnswer(6000e8);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), cap);
  }

  function test_GivenZeroCap_ThenZero() external {
    _setPricingFull(START_WEI, 0);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), 0);
  }

  function test_GivenInsufficientBudget_ThenZero() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    deal(address(underlying), address(fm), 0);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), 0);
  }

  function test_GivenTipUnderThePriorityCap_ThenPricedAtTxGasPrice() external {
    _setPricing(START_WEI);
    uint256 tip = fm.MAX_PRIORITY_FEE_WEI() / 2;
    vm.fee(START_WEI + 1 gwei);
    vm.txGasPrice(START_WEI + 1 gwei + tip);
    assertEq(
      fm.quoteSubsidy(WITHDRAWAL), (MODELED_GAS + fm.TX_OVERHEAD_GAS()) * (1 gwei + tip) * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenTipAboveMaxPriorityFee_ThenPricedAtBasefeePlusMaxPriorityFee() external {
    _setPricing(START_WEI);
    vm.fee(START_WEI + 1 gwei);
    vm.txGasPrice(START_WEI + 1 gwei + 5 gwei);
    assertEq(
      fm.quoteSubsidy(WITHDRAWAL),
      (MODELED_GAS + fm.TX_OVERHEAD_GAS()) * (1 gwei + fm.MAX_PRIORITY_FEE_WEI()) * TOKEN_WEI_PER_ETH / 1e18
    );
  }

  function test_GivenZeroFeedPrice_ThenZero() external {
    MockV3Aggregator zeroFeed = new MockV3Aggregator(8, 0);
    WithdrawalSubsidyManager zfm =
      new WithdrawalSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(zeroFeed)));
    underlying.mint(address(zfm), 1_000_000 ether);
    vm.prank(OWNER);
    zfm.setFlowPricing(
      WITHDRAWAL,
      WithdrawalSubsidyManager.FlowPricing({startPriceWei: START_WEI, modeledGas: MODELED_GAS, maxSubsidy: UNBOUND_CAP})
    );
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(zfm.quoteSubsidy(WITHDRAWAL), 0);
  }

  function test_GivenNegativeFeedPrice_WhenQuoted_ThenZero() external {
    _setPricing(START_WEI);
    priceFeed.setAnswer(-1);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), 0);
  }

  function test_GivenStaleFeed_WhenQuoted_ThenZero() external {
    _setPricing(START_WEI);
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp - (1 hours + 1));
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), 0);
  }

  function test_GivenAFeedDatedAhead_WhenQuoted_ThenZero() external {
    _setPricing(START_WEI);
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp + 1);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), 0);
  }

  function test_GivenFeedExactlyAtMaxAge_WhenQuoted_ThenPricedAtFeedRate() external {
    _setPricing(START_WEI);
    vm.warp(10 hours);
    priceFeed.setUpdatedAt(block.timestamp - 1 hours);
    _setGasPrice(GAS_PRICE_WEI);
    assertEq(fm.quoteSubsidy(WITHDRAWAL), _priced(MODELED_GAS + fm.TX_OVERHEAD_GAS()));
  }

  function test_GivenFeedDecimalsPastThePowerOfTen_WhenQuoted_ThenZero() external {
    MockV3Aggregator wideFeed = new MockV3Aggregator(78, 3000e8);
    WithdrawalSubsidyManager wfm =
      new WithdrawalSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(wideFeed)));
    underlying.mint(address(wfm), 1_000_000 ether);
    vm.prank(OWNER);
    wfm.setFlowPricing(
      WITHDRAWAL,
      WithdrawalSubsidyManager.FlowPricing({startPriceWei: START_WEI, modeledGas: MODELED_GAS, maxSubsidy: UNBOUND_CAP})
    );
    _setGasPrice(GAS_PRICE_WEI);

    assertEq(wfm.quoteSubsidy(WITHDRAWAL), 0);
  }

  function test_GivenUnknownExecutor_WhenPaySubsidy_ThenReverts() external {
    _setPricing(START_WEI);
    _setGasPrice(GAS_PRICE_WEI);
    vm.prank(EXECUTOR);
    vm.expectRevert(Errors.WithdrawalSubsidyManager__UnauthorizedExecutor.selector);
    fm.paySubsidy(WITHDRAWAL, TIP_RECIPIENT);
  }

  function test_GivenZeroTipRecipient_WhenPaySubsidy_ThenReverts() external {
    _setPricing(START_WEI);
    _allowExecutor(EXECUTOR);
    vm.prank(EXECUTOR);
    vm.expectRevert(Errors.WithdrawalSubsidyManager__ZeroTipRecipient.selector);
    fm.paySubsidy(WITHDRAWAL, address(0));
  }

  function test_GivenAllowedExecutor_WhenPaySubsidy_ThenTransfersTheQuote() external {
    _setPricing(START_WEI);
    _allowExecutor(EXECUTOR);
    _setGasPrice(GAS_PRICE_WEI);
    uint256 expected = fm.quoteSubsidy(WITHDRAWAL);
    assertGt(expected, 0);

    vm.prank(EXECUTOR);
    uint256 paid = fm.paySubsidy(WITHDRAWAL, TIP_RECIPIENT);

    assertEq(paid, expected);
    assertEq(underlying.balanceOf(TIP_RECIPIENT), expected);
  }

  function test_GivenUnpricedFlow_WhenPaySubsidy_ThenPaysNothing() external {
    _setPricing(START_WEI);
    _allowExecutor(EXECUTOR);
    _setGasPrice(GAS_PRICE_WEI);

    vm.prank(EXECUTOR);
    uint256 paid = fm.paySubsidy(NOTES_REFUND, TIP_RECIPIENT);

    assertEq(paid, 0);
    assertEq(underlying.balanceOf(TIP_RECIPIENT), 0);
  }

  function test_GivenProverBatch_ThenQuoteIsCountTimesFlatSubsidy() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    assertEq(fm.batchProverSubsidy(3), 3 * SUBSIDY_PER_PROVER_CLAIM);
  }

  function test_GivenEmptyProverBatch_ThenZero() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    assertEq(fm.batchProverSubsidy(0), 0);
  }

  function test_GivenZeroProverSubsidy_ThenZero() external {
    _setProverPricing(0);
    assertEq(fm.batchProverSubsidy(3), 0);
  }

  function test_GivenInsufficientBudget_WhenProverBatchQuoted_ThenCappedToReserve() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    deal(address(underlying), address(fm), 2 * SUBSIDY_PER_PROVER_CLAIM);
    assertEq(fm.batchProverSubsidy(2), 2 * SUBSIDY_PER_PROVER_CLAIM);
    assertEq(fm.batchProverSubsidy(3), 2 * SUBSIDY_PER_PROVER_CLAIM);
  }

  function test_GivenAnyGasPrice_ThenProverQuoteDoesNotMove() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    _setGasPrice(1);
    uint256 atCheapGas = fm.batchProverSubsidy(2);
    _setGasPrice(50 gwei);
    assertEq(fm.batchProverSubsidy(2), atCheapGas);
    assertEq(atCheapGas, 2 * SUBSIDY_PER_PROVER_CLAIM);
  }

  function test_GivenBadFeed_ThenProverQuoteDoesNotMove() external {
    _setProverPricing(SUBSIDY_PER_PROVER_CLAIM);
    priceFeed.setAnswer(-1);
    assertEq(fm.batchProverSubsidy(2), 2 * SUBSIDY_PER_PROVER_CLAIM);
  }

  function test_GivenNonPortalCaller_WhenReleaseCalled_ThenReverts() external {
    vm.expectRevert(Errors.WithdrawalSubsidyManager__UnauthorizedPortal.selector);
    fm.release(IERC20(address(underlying)), 1, address(this));
  }

  function test_GivenWrongToken_WhenReleaseCalled_ThenReverts() external {
    address fakeToken = address(new OxideMock());
    vm.prank(address(portal));
    vm.expectRevert(Errors.WithdrawalSubsidyManager__WrongToken.selector);
    fm.release(IERC20(fakeToken), 1, address(this));
  }

  function test_GivenPortalCallerAndCorrectToken_WhenReleaseCalled_ThenTransfers() external {
    vm.prank(address(portal));
    fm.release(IERC20(address(underlying)), 1 ether, address(this));
    assertEq(underlying.balanceOf(address(this)), 1 ether);
  }

  function _priced(uint256 _gas) internal pure returns (uint256) {
    return _gas * EXCESS_WEI * TOKEN_WEI_PER_ETH / 1e18;
  }

  function _setPricing(uint256 _startPriceWei) internal {
    _setPricingFull(_startPriceWei, UNBOUND_CAP);
  }

  function _setPricingFull(uint256 _startPriceWei, uint256 _cap) internal {
    _setFlowPricing(WITHDRAWAL, _startPriceWei, MODELED_GAS, _cap);
  }

  function _setProverPricing(uint256 _subsidyPerProverClaim) internal {
    _setFlowPricing(WITHDRAWAL, SUBSIDY_OFF_WEI, 0, 0);
    vm.prank(OWNER);
    fm.setProverClaimSubsidy(_subsidyPerProverClaim);
  }

  function _setFlowPricing(
    IWithdrawalExecutor.Flow _flow,
    uint256 _startPriceWei,
    uint256 _modeledGas,
    uint256 _maxSubsidy
  ) internal {
    vm.prank(OWNER);
    fm.setFlowPricing(
      _flow,
      WithdrawalSubsidyManager.FlowPricing({
        startPriceWei: _startPriceWei, modeledGas: _modeledGas, maxSubsidy: _maxSubsidy
      })
    );
  }

  function _allowExecutor(address _executor) internal {
    vm.prank(OWNER);
    fm.setExecutorAllowed(_executor, true);
  }

  function _setGasPrice(uint256 _gasPriceWei) internal {
    vm.fee(_gasPriceWei);
    vm.txGasPrice(_gasPriceWei);
  }
}

contract OxideMock {
  function transfer(address, uint256) external pure returns (bool) {
    return true;
  }
}
