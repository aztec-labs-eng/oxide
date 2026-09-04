// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@periphery/Errors.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

/// @dev DepositSubsidyManager's constructor only reads POOL() and UNDERLYING(); this stands in for a portal whose
///      underlying has different decimals than the fixture token.
contract FakeTippedPortal {
  address public immutable POOL;
  IERC20 public immutable UNDERLYING;

  constructor(address _pool, IERC20 _underlying) {
    POOL = _pool;
    UNDERLYING = _underlying;
  }
}

/// @dev 6-dec variant of the 18-dec fixture token, for the cross-decimals scaling test.
contract SixDecERC20 is TestERC20 {
  constructor(string memory _name, string memory _symbol, address _owner) TestERC20(_name, _symbol, _owner) {}

  function decimals() public pure override returns (uint8) {
    return 6;
  }
}

contract DepositSubsidyManagerTest is OxidePortalBase {
  DepositSubsidyManager internal sm;
  MockV3Aggregator internal feed;

  address internal constant RECIPIENT = address(0xBEEF);

  uint128 internal constant FEE = 1e17; // 0.1 of the 18-dec test token
  int256 internal constant ETH_USD = 2500e8; // Chainlink 8-dec answer
    // At 0.4 gwei basefee, the 8-dec 2500e8 feed and an 18-dec token make the gas leg equal
    // `priced gas * 1e12` exactly.
  uint256 internal constant GAS_LEG_UNIT_FEE = 4e8;
  /// @dev A measured sweep frame; the refund allowance takes a fifth of it, leaving a round 200k priced.
  uint256 internal constant MEASURED_GAS = 250_000;
  uint256 internal constant PRICED_GAS = 200_000;
  uint256 internal constant GAS_LEG = PRICED_GAS * 1e12;

  function setUp() public virtual override {
    super.setUp();
    sm = DepositSubsidyManager(address(depositSubsidyManager));
    feed = new MockV3Aggregator(8, ETH_USD);
  }

  // ─── constructor ───

  function test_GivenConstructed_ThenImmutablesDerivedFromPortal() external view {
    assertEq(sm.PORTAL(), address(portal));
    assertEq(sm.POOL(), address(pool));
    assertEq(address(sm.TOKEN()), address(underlying));
  }

  function test_GivenConstructed_ThenPriceFeedStored() external {
    DepositSubsidyManager fresh =
      new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)));
    assertEq(address(fresh.PRICE_FEED()), address(feed));
  }

  function test_GivenConstructed_ThenOwnerIsConstructorArg() external view {
    assertEq(sm.owner(), OWNER);
    assertTrue(OWNER != address(this));
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new DepositSubsidyManager(address(0), address(portal), AggregatorV3Interface(address(feed)));
  }

  function test_GivenCodelessFeed_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.DepositSubsidyManager__FeedWithoutCode.selector);
    new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(makeAddr("eoa-feed")));

    vm.expectRevert(Errors.DepositSubsidyManager__FeedWithoutCode.selector);
    new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(0)));
  }

  // ─── release ───

  function test_GivenPoolCallerAndCorrectToken_WhenReleaseCalled_ThenTransfers() external {
    _fund(1000);

    vm.prank(address(pool));
    sm.release(IERC20(address(underlying)), 250, RECIPIENT);

    assertEq(underlying.balanceOf(RECIPIENT), 250);
    assertEq(underlying.balanceOf(address(sm)), 750);
  }

  function test_GivenNonPoolCaller_WhenReleaseCalled_ThenUnauthorizedPoolReverts() external {
    _fund(1000);

    vm.expectRevert(Errors.DepositSubsidyManager__UnauthorizedPool.selector);
    sm.release(IERC20(address(underlying)), 100, RECIPIENT);
  }

  function test_GivenWrongToken_WhenReleaseCalled_ThenWrongTokenReverts() external {
    TestERC20 other = new TestERC20("Other", "OT", address(this));

    vm.prank(address(pool));
    vm.expectRevert(Errors.DepositSubsidyManager__WrongToken.selector);
    sm.release(IERC20(address(other)), 100, RECIPIENT);
  }

  // ─── setDepositConfig ───

  function test_GivenOwner_WhenSetDepositConfig_ThenStores() external {
    vm.prank(OWNER);
    sm.setDepositConfig(FEE, 5e18, FEE, 0);

    (uint128 approximateMinProfit, uint128 max, uint128 minFee, uint128 startPriceWei) = sm.$depositConfig();
    assertEq(approximateMinProfit, FEE);
    assertEq(max, 5e18);
    assertEq(startPriceWei, 0);
    assertEq(minFee, FEE);
  }

  function test_GivenNonOwner_WhenSetDepositConfig_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    sm.setDepositConfig(FEE, 5e18, FEE, 0);
  }

  // ─── depositSubsidy: computation ───

  function test_GivenNoDepositConfig_WhenDepositSubsidyQueried_ThenZero() external {
    _fund(10e18);
    assertEq(_query(FEE), 0);
  }

  function test_GivenRealisticConfig_WhenDepositSubsidyQueried_ThenExactAmount() external {
    // Gas leg == GAS_LEG at the unit-fee basefee; +approximateMinProfit 1e17 −fee 1e17 cancels.
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), GAS_LEG);
  }

  function test_GivenAnExpensiveSweep_WhenDepositSubsidyQueried_ThenTheGasLegGrowsWithIt() external {
    // The quote tracks what the sweep burnt: an expensive intent draws its own cost, a cheap one draws less. Past
    // 300k of measured gas the refund allowance is flat, so the leg grows one for one from there.
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(1000e18);

    assertEq(sm.quoteSubsidy(address(portal), FEE, 600_000), (600_000 - 60_000) * 1e12);
    assertEq(sm.quoteSubsidy(address(portal), FEE, 700_000), (700_000 - 60_000) * 1e12);
  }

  function test_GivenASmallSweep_WhenDepositSubsidyQueried_ThenTheRefundAllowanceIsCappedAtAFifth() external {
    // Below 300k the EVM would cap the sweep's own refund at a fifth of it, and so does the allowance.
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(100e18);

    assertEq(sm.quoteSubsidy(address(portal), FEE, 100_000), 80_000 * 1e12);
  }

  function test_GivenZeroMeasuredGas_WhenDepositSubsidyQueried_ThenNoGasLeg() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    // Profit target above the fee, so a zero gas leg still leaves something to read.
    vm.prank(OWNER);
    sm.setDepositConfig(2 * FEE, type(uint128).max, FEE, 0);
    _fund(100e18);

    assertEq(sm.quoteSubsidy(address(portal), FEE, 0), FEE);
  }

  function test_GivenTargetAtOrBelowFee_WhenDepositSubsidyQueried_ThenZero() external {
    // Default zero basefee keeps the gas leg off.
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(10e18);

    assertEq(_query(FEE), 0); // target == fee
    assertEq(_query(FEE + 1), 0); // target < fee
  }

  function test_GivenComputedExceedsMax_WhenDepositSubsidyQueried_ThenCappedAtMax() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, 5e16); // clearly below the gas leg
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), 5e16);
  }

  function test_GivenMaxZero_WhenDepositSubsidyQueried_ThenZero() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, 0);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), 0);
  }

  function test_GivenNonStandardFeedDecimals_WhenDepositSubsidyQueried_ThenScaledByFeedDecimals() external {
    MockV3Aggregator feed18 = new MockV3Aggregator(18, 2500e18);
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed18));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), GAS_LEG);
  }

  function test_Given6DecimalToken_WhenDepositSubsidyQueried_ThenScaledByTokenDecimals() external {
    SixDecERC20 token6 = new SixDecERC20("Six", "S6", address(this));
    FakeTippedPortal portal6 = new FakeTippedPortal(address(pool), IERC20(address(token6)));
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    sm = new DepositSubsidyManager(OWNER, address(portal6), AggregatorV3Interface(address(feed)));
    vm.prank(OWNER);
    sm.setDepositConfig(1e5, type(uint128).max, 1e5, 0); // 0.1 of the 6-dec token
    token6.mint(address(sm), PRICED_GAS + 10e6);

    // Same gas leg as the 18-dec case, scaled to the 6-dec token.
    assertEq(sm.quoteSubsidy(address(portal6), 1e5, MEASURED_GAS), PRICED_GAS);
  }

  // ─── depositSubsidy: the start price and the priority-fee cap ───

  function test_GivenGasPriceAtTheStartPrice_WhenQueried_ThenZero() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    vm.prank(OWNER);
    sm.setDepositConfig(FEE, type(uint128).max, FEE, uint128(GAS_LEG_UNIT_FEE));
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), 0);
  }

  function test_GivenGasPriceAboveTheStartPrice_WhenQueried_ThenOnlyTheMarginIsPriced() external {
    // Half the gas price sits under the floor, so the leg is half what it would be without one.
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    vm.prank(OWNER);
    sm.setDepositConfig(FEE, type(uint128).max, FEE, uint128(GAS_LEG_UNIT_FEE / 2));
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), GAS_LEG / 2);
  }

  function test_GivenAGenerousPriorityFee_WhenQueried_ThenPricedAtTheCap() external {
    // A relayer cannot bid its own reimbursement up: the quote prices basefee plus the cap, not the whole tip.
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE + 1 gwei);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(100e18);

    uint256 cappedRate = GAS_LEG_UNIT_FEE + sm.MAX_PRIORITY_FEE_WEI();
    assertEq(_query(FEE), (GAS_LEG / GAS_LEG_UNIT_FEE) * cappedRate);
  }

  function test_GivenAModestPriorityFee_WhenQueried_ThenPricedAtWhatTheRelayerPays() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE + 0.05 gwei);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(100e18);

    assertEq(_query(FEE), (GAS_LEG / GAS_LEG_UNIT_FEE) * (GAS_LEG_UNIT_FEE + 0.05 gwei));
  }

  // ─── depositSubsidy: budget rule (capped at balance) ───

  function test_GivenBudgetExactlyMatches_WhenDepositSubsidyQueried_ThenFullReturned() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max); // fee == target: the deterministic quote is the gas leg alone
    _fund(GAS_LEG);

    assertEq(_query(FEE), GAS_LEG);
  }

  function test_GivenBudgetOneShort_WhenDepositSubsidyQueried_ThenBalanceReturned() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG - 1);

    assertEq(_query(FEE), GAS_LEG - 1);
  }

  // ─── depositSubsidy: farming gate (fee below the profit target) ───

  function test_GivenFeeBelowMinProfit_WhenDepositSubsidyQueried_ThenZero() external {
    // Gas leg on and budget generous: the whole quote is refused, not just the profit slice.
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE - 1), 0);
    assertEq(_query(0), 0);
  }

  function test_GivenFeeAtMinProfit_WhenDepositSubsidyQueried_ThenQuoted() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), GAS_LEG);
  }

  function test_GivenZeroMinFee_ThenBelowProfitFeeQuoted() external {
    // Floor lowered below the profit target: a cheap-fee deposit is quoted again (profit budget-funded).
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    vm.prank(OWNER);
    sm.setDepositConfig(FEE, type(uint128).max, 0, 0);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(0), GAS_LEG + FEE);
  }

  // ─── depositSubsidy: gates ───

  function test_GivenThePoolsVestigialQuote_ThenItAlwaysAnswersZero() external {
    // The deployed Pool calls this from inside `relayedDeposit`, where nothing can measure the sweep. Answering
    // zero is what keeps the Pool's release leg unreachable.
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(sm.depositSubsidy(address(portal), IERC20(address(underlying)), FEE), 0);
  }

  function test_GivenWrongPortal_WhenDepositSubsidyQueried_ThenReverts() external {
    vm.expectRevert(Errors.DepositSubsidyManager__WrongPortal.selector);
    sm.quoteSubsidy(address(0xDEAD), FEE, MEASURED_GAS);
  }

  // ─── depositSubsidy: price-feed validation (GK-840) ───

  function test_GivenNegativeFeedPrice_WhenDepositSubsidyQueried_ThenReturnsZero() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE); // a valid feed would yield GAS_LEG here
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    feed.setAnswer(-1);
    assertEq(_query(FEE), 0); // negative reading: no subsidy
  }

  function test_GivenStaleFeed_WhenDepositSubsidyQueried_ThenReturnsZero() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE); // a valid feed would yield GAS_LEG here
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    vm.warp(10 hours);
    feed.setUpdatedAt(block.timestamp - (1 hours + 1)); // one second past the max age
    assertEq(_query(FEE), 0); // stale reading: no subsidy
  }

  function test_GivenFeedExactlyAtMaxAge_WhenDepositSubsidyQueried_ThenAccepted() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    vm.warp(10 hours);
    feed.setUpdatedAt(block.timestamp - 1 hours); // exactly the max age is still fresh
    assertEq(_query(FEE), GAS_LEG);
  }

  function test_GivenZeroFeedPrice_WhenDepositSubsidyQueried_ThenGasLegIsZero() external {
    // Zero is allowed: gas leg clamps to zero, only the approximateMinProfit − fee leg remains.
    vm.fee(GAS_LEG_UNIT_FEE);
    vm.txGasPrice(GAS_LEG_UNIT_FEE); // basefee irrelevant once the price is zero
    _newSm(address(feed));
    vm.prank(OWNER);
    sm.setDepositConfig(2 * FEE, type(uint128).max, FEE, 0);
    _fund(10e18);

    feed.setAnswer(0);
    assertEq(_query(FEE), FEE); // 2*FEE target − FEE fee, no gas leg
  }

  // ─── defund ───

  function test_GivenOwner_WhenDefundCalled_ThenTransfersFullBalanceToOwner() external {
    _fund(1000);

    vm.prank(OWNER);
    sm.defund();

    assertEq(underlying.balanceOf(OWNER), 1000);
    assertEq(underlying.balanceOf(address(sm)), 0);
  }

  function test_GivenNonOwner_WhenDefundCalled_ThenReverts() external {
    _fund(1000);

    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    sm.defund();
  }

  // ─── helpers ───

  function _fund(uint256 _amount) internal {
    underlying.mint(address(sm), _amount);
  }

  /// @dev The price feed is an immutable, so varying it takes a fresh manager.
  function _newSm(address _feed) internal {
    sm = new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(_feed));
  }

  /// @dev Min fee mirrors the deploy default: the profit target.
  function _setDeposit(uint128 _approximateMinProfit, uint128 _max) internal {
    vm.prank(OWNER);
    sm.setDepositConfig(_approximateMinProfit, _max, _approximateMinProfit, 0);
  }

  function _query(uint256 _fee) internal view returns (uint256) {
    return sm.quoteSubsidy(address(portal), _fee, MEASURED_GAS);
  }
}
