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
  /// @dev The floor the quote keeps below what the relayer paid. Non-zero because the config demands it, and one
  ///      wei so the priced rate is still the round `GAS_LEG_UNIT_FEE` when the basefee sits one wei above it.
  uint128 internal constant START_PRICE = 1;
  uint256 internal constant BASEFEE = GAS_LEG_UNIT_FEE + START_PRICE;
  /// @dev The modeled sweep gas these quotes are taken at; a round figure so the gas leg reads back exactly.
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
      new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)), sipaFactory);
    assertEq(address(fresh.PRICE_FEED()), address(feed));
  }

  function test_GivenConstructed_ThenOwnerIsConstructorArg() external view {
    assertEq(sm.owner(), OWNER);
    assertTrue(OWNER != address(this));
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new DepositSubsidyManager(address(0), address(portal), AggregatorV3Interface(address(feed)), sipaFactory);
  }

  function test_GivenCodelessFeed_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.DepositSubsidyManager__FeedWithoutCode.selector);
    new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(makeAddr("eoa-feed")), sipaFactory);

    vm.expectRevert(Errors.DepositSubsidyManager__FeedWithoutCode.selector);
    new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(0)), sipaFactory);
  }

  // ─── setDepositConfig ───

  function test_GivenOwner_WhenSetDepositConfig_ThenStoresAndAnnounces() external {
    vm.expectEmit(true, true, true, true, address(sm));
    emit DepositSubsidyManager.DepositConfigSet(FEE, 5e18, FEE, START_PRICE);
    vm.prank(OWNER);
    sm.setDepositConfig(FEE, 5e18, FEE, START_PRICE);

    (uint128 approximateMinProfit, uint128 max, uint128 minFee, uint128 startPriceWei) = sm.$depositConfig();
    assertEq(approximateMinProfit, FEE);
    assertEq(max, 5e18);
    assertEq(startPriceWei, START_PRICE);
    assertEq(minFee, FEE);
  }

  function test_GivenNonOwner_WhenSetDepositConfig_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    sm.setDepositConfig(FEE, 5e18, FEE, START_PRICE);
  }

  /// @dev A profit target above the fee floor is collectable on every self-sweep: deposit into your own SIPA, sweep
  ///      it yourself, and the fee comes straight back while the difference does not. The setter refuses it rather
  ///      than trusting the deploy to get it right.
  function test_GivenProfitAboveTheFeeFloor_WhenSetDepositConfig_ThenReverts() external {
    vm.prank(OWNER);
    vm.expectRevert(abi.encodeWithSelector(Errors.DepositSubsidyManager__ProfitAboveFeeFloor.selector, FEE + 1, FEE));
    sm.setDepositConfig(FEE + 1, 5e18, FEE, START_PRICE);
  }

  /// @dev A zero floor pays gas at exactly what it cost, so padding the measurement is free for a relayer that
  ///      recovers its own priority fee. The floor is the whole margin, so it may not be zero.
  function test_GivenAZeroStartPrice_WhenSetDepositConfig_ThenReverts() external {
    vm.prank(OWNER);
    vm.expectRevert(Errors.DepositSubsidyManager__ZeroStartPrice.selector);
    sm.setDepositConfig(FEE, 5e18, FEE, 0);
  }

  // ─── depositSubsidy: computation ───

  function test_GivenNoDepositConfig_WhenDepositSubsidyQueried_ThenZero() external {
    _fund(10e18);
    assertEq(_query(FEE), 0);
  }

  function test_GivenRealisticConfig_WhenDepositSubsidyQueried_ThenExactAmount() external {
    // Gas leg == GAS_LEG at the unit-fee basefee; +approximateMinProfit 1e17 −fee 1e17 cancels.
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), GAS_LEG);
  }

  function test_GivenADearerIntent_WhenDepositSubsidyQueried_ThenTheGasLegGrowsWithIt() external {
    // The quote is linear in the intent's modeled gas, so a dearer intent draws proportionally more.
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(1000e18);

    assertEq(sm.quoteSubsidy(FEE, 600_000), 600_000 * 1e12);
    assertEq(sm.quoteSubsidy(FEE, 700_000), 700_000 * 1e12);
  }

  function test_GivenZeroSweepGas_WhenDepositSubsidyQueried_ThenNoGasLeg() external {
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(100e18);

    // A token with no gas model draws nothing rather than the bare profit target.
    assertEq(sm.quoteSubsidy(FEE, 0), 0);
    assertEq(sm.quoteSubsidy(2 * FEE, 0), 0);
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
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, 5e16); // clearly below the gas leg
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), 5e16);
  }

  function test_GivenMaxZero_WhenDepositSubsidyQueried_ThenZero() external {
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, 0);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), 0);
  }

  function test_GivenNonStandardFeedDecimals_WhenDepositSubsidyQueried_ThenScaledByFeedDecimals() external {
    MockV3Aggregator feed18 = new MockV3Aggregator(18, 2500e18);
    _priceGas();
    _newSm(address(feed18));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), GAS_LEG);
  }

  function test_Given6DecimalToken_WhenDepositSubsidyQueried_ThenScaledByTokenDecimals() external {
    SixDecERC20 token6 = new SixDecERC20("Six", "S6", address(this));
    FakeTippedPortal portal6 = new FakeTippedPortal(address(pool), IERC20(address(token6)));
    _priceGas();
    sm = new DepositSubsidyManager(OWNER, address(portal6), AggregatorV3Interface(address(feed)), sipaFactory);
    vm.prank(OWNER);
    sm.setDepositConfig(1e5, type(uint128).max, 1e5, START_PRICE); // 0.1 of the 6-dec token
    token6.mint(address(sm), PRICED_GAS + 10e6);

    // Same gas leg as the 18-dec case, scaled to the 6-dec token.
    assertEq(sm.quoteSubsidy(1e5, PRICED_GAS), PRICED_GAS);
  }

  // ─── depositSubsidy: the start price and the priority-fee cap ───

  function test_GivenGasPriceAtTheStartPrice_WhenQueried_ThenZero() external {
    _priceGas();
    _newSm(address(feed));
    vm.prank(OWNER);
    sm.setDepositConfig(FEE, type(uint128).max, FEE, uint128(BASEFEE));
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), 0);
  }

  function test_GivenGasPriceAboveTheStartPrice_WhenQueried_ThenOnlyTheMarginIsPriced() external {
    // Half the gas price sits under the floor, so the leg is half what it would be without one.
    _priceGas();
    _newSm(address(feed));
    vm.prank(OWNER);
    sm.setDepositConfig(FEE, type(uint128).max, FEE, uint128(BASEFEE - GAS_LEG_UNIT_FEE / 2));
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), GAS_LEG / 2);
  }

  function test_GivenAPriorityFee_WhenQueried_ThenNoneOfItIsPriced() external {
    // The tip is the relayer's own, and a relayer that builds its own block gets it straight back. Reimbursing it
    // would pay that relayer more per unit of gas than the gas cost it, which is padding at a profit.
    vm.fee(BASEFEE);
    vm.txGasPrice(BASEFEE + 1 gwei);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(100e18);

    assertEq(_query(FEE), GAS_LEG, "the quote must price the basefee and nothing above it");

    vm.txGasPrice(BASEFEE + 0.05 gwei);
    assertEq(_query(FEE), GAS_LEG, "a modest tip is priced the same as a generous one: not at all");
  }

  function test_GivenAnUnpricedCall_WhenQueried_ThenZero() external {
    // An `eth_call` with no gas price reports `tx.gasprice` as zero, and the quote floors there rather than
    // paying out the basefee to a caller that never paid it. The relayer prices its simulation for this reason.
    vm.fee(BASEFEE);
    vm.txGasPrice(0);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(100e18);

    assertEq(_query(FEE), 0);
  }

  // ─── depositSubsidy: budget rule (capped at balance) ───

  function test_GivenBudgetExactlyMatches_WhenDepositSubsidyQueried_ThenFullReturned() external {
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max); // fee == target: the deterministic quote is the gas leg alone
    _fund(GAS_LEG);

    assertEq(_query(FEE), GAS_LEG);
  }

  function test_GivenBudgetOneShort_WhenDepositSubsidyQueried_ThenBalanceReturned() external {
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG - 1);

    assertEq(_query(FEE), GAS_LEG - 1);
  }

  // ─── depositSubsidy: farming gate (fee below the profit target) ───

  function test_GivenFeeBelowMinProfit_WhenDepositSubsidyQueried_ThenZero() external {
    // Gas leg on and budget generous: the whole quote is refused, not just the profit slice.
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE - 1), 0);
    assertEq(_query(0), 0);
  }

  function test_GivenFeeAtMinProfit_WhenDepositSubsidyQueried_ThenQuoted() external {
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), GAS_LEG);
  }

  function test_GivenZeroMinFee_ThenAZeroFeeDepositIsQuotedItsGasAlone() external {
    // The floor and the profit target move together — the invariant ties them — so dropping the floor to zero drops
    // the target with it, and a zero-fee deposit draws its gas and nothing more.
    _priceGas();
    _newSm(address(feed));
    vm.prank(OWNER);
    sm.setDepositConfig(0, type(uint128).max, 0, START_PRICE);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(0), GAS_LEG);
  }

  // ─── depositSubsidy: price-feed validation (GK-840) ───

  function test_GivenNegativeFeedPrice_WhenDepositSubsidyQueried_ThenReturnsZero() external {
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    feed.setAnswer(-1);
    assertEq(_query(FEE), 0); // negative reading: no subsidy
  }

  function test_GivenStaleFeed_WhenDepositSubsidyQueried_ThenReturnsZero() external {
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    vm.warp(10 hours);
    feed.setUpdatedAt(block.timestamp - (1 hours + 1)); // one second past the max age
    assertEq(_query(FEE), 0); // stale reading: no subsidy
  }

  function test_GivenFeedExactlyAtMaxAge_WhenDepositSubsidyQueried_ThenAccepted() external {
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    vm.warp(10 hours);
    feed.setUpdatedAt(block.timestamp - 1 hours); // exactly the max age is still fresh
    assertEq(_query(FEE), GAS_LEG);
  }

  function test_GivenZeroFeedPrice_WhenDepositSubsidyQueried_ThenGasLegIsZero() external {
    // Zero is allowed rather than treated as a broken reading: the gas leg clamps to zero and the fee covers the
    // profit target on its own, so the quote is zero and the sweep still lands.
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(10e18);

    feed.setAnswer(0);
    assertEq(_query(FEE), 0);
  }

  /// @dev A feed answering ahead of the chain used to underflow the staleness subtraction and revert the whole
  ///      sweep. A bad reading must cost the subsidy, never the deposit.
  function test_GivenAFeedDatedAhead_WhenDepositSubsidyQueried_ThenReturnsZero() external {
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    vm.warp(10 hours);
    feed.setUpdatedAt(block.timestamp + 1);
    assertEq(_query(FEE), 0);
  }

  /// @dev An answer far above any real ETH price is still positive, still fresh and still dated behind the block, so
  ///      every reading check passes it. Multiplied out as one product it overflows and takes the whole sweep with
  ///      it: at this fixture's gas that product is `200_000 * 4e8 * answer * 1e18`, which leaves a uint256 above an
  ///      answer of roughly 1.4e45. The rate divides down before the gas leg is applied to it, so the quote
  ///      saturates at the configured max instead and a bad price costs the subsidy rather than the deposit.
  function test_GivenAnAnswerThatWouldOverflowTheProduct_WhenDepositSubsidyQueried_ThenCappedNotReverted() external {
    uint128 cap = 1e18;
    _priceGas();
    _newSm(address(feed));
    _setDeposit(FEE, cap);
    _fund(GAS_LEG + 10e18);

    feed.setAnswer(1e50);
    assertEq(_query(FEE), cap);
  }

  /// @dev `decimals()` is the feed's to report, and one whose power of ten does not fit a uint256 would revert the
  ///      sweep on the exponentiation. Treated as a bad reading instead, so it costs the subsidy and not the deposit.
  function test_GivenFeedDecimalsPastThePowerOfTen_WhenDepositSubsidyQueried_ThenReturnsZero() external {
    MockV3Aggregator wideFeed = new MockV3Aggregator(78, ETH_USD);
    _priceGas();
    _newSm(address(wideFeed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), 0);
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
    sm = new DepositSubsidyManager(OWNER, address(portal), AggregatorV3Interface(_feed), sipaFactory);
  }

  /// @dev Min fee mirrors the deploy default: the profit target.
  function _setDeposit(uint128 _approximateMinProfit, uint128 _max) internal {
    vm.prank(OWNER);
    sm.setDepositConfig(_approximateMinProfit, _max, _approximateMinProfit, START_PRICE);
  }

  /// @dev Basefee one wei above the unit fee, so the quote prices the round unit fee once the floor comes off.
  function _priceGas() internal {
    vm.fee(BASEFEE);
    vm.txGasPrice(BASEFEE);
  }

  function _query(uint256 _fee) internal view returns (uint256) {
    return sm.quoteSubsidy(_fee, PRICED_GAS);
  }
}
