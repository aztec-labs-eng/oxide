// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {IDepositGateway} from "@periphery/interfaces/IDepositGateway.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@periphery/Errors.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

/// @dev DepositSubsidyManager's constructor only reads the gateway Portal and token. This stands in for a Portal whose
///      underlying has different decimals than the fixture token.
contract FakeDepositGateway {
  address public immutable PORTAL;
  IERC20 public immutable TOKEN;

  constructor(address _portal, IERC20 _token) {
    PORTAL = _portal;
    TOKEN = _token;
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
    // CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS * 1e12 exactly.
  uint256 internal constant GAS_LEG_UNIT_FEE = 4e8;
  uint256 internal constant SWEEP_GAS = uint256(OxideConstants.CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS);
  uint256 internal constant GAS_LEG = SWEEP_GAS * 1e12;

  function setUp() public virtual override {
    super.setUp();
    sm = DepositSubsidyManager(address(depositSubsidyManager));
    feed = new MockV3Aggregator(8, ETH_USD);
  }

  // ─── constructor ───

  function test_GivenConstructed_ThenImmutablesDerivedFromGateway() external view {
    assertEq(sm.PORTAL(), address(portal));
    assertEq(sm.GATEWAY(), address(depositGateway));
    assertEq(address(sm.TOKEN()), address(underlying));
  }

  function test_GivenConstructed_ThenPriceFeedStored() external {
    DepositSubsidyManager fresh = new DepositSubsidyManager(OWNER, depositGateway, AggregatorV3Interface(address(feed)));
    assertEq(address(fresh.PRICE_FEED()), address(feed));
  }

  function test_GivenConstructed_ThenOwnerIsConstructorArg() external view {
    assertEq(sm.owner(), OWNER);
    assertTrue(OWNER != address(this));
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new DepositSubsidyManager(address(0), depositGateway, AggregatorV3Interface(address(feed)));
  }

  function test_GivenCodelessFeed_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.DepositSubsidyManager__FeedWithoutCode.selector);
    new DepositSubsidyManager(OWNER, depositGateway, AggregatorV3Interface(makeAddr("eoa-feed")));

    vm.expectRevert(Errors.DepositSubsidyManager__FeedWithoutCode.selector);
    new DepositSubsidyManager(OWNER, depositGateway, AggregatorV3Interface(address(0)));
  }

  // ─── release ───

  function test_GivenGatewayCallerAndCorrectToken_WhenReleaseCalled_ThenTransfers() external {
    _fund(1000);

    vm.prank(address(depositGateway));
    sm.release(IERC20(address(underlying)), 250, RECIPIENT);

    assertEq(underlying.balanceOf(RECIPIENT), 250);
    assertEq(underlying.balanceOf(address(sm)), 750);
  }

  function test_GivenSubsidyReleased_WhenSecondSubsidyQuotedInSameTransaction_ThenReturnsZero() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);
    assertEq(_query(FEE), GAS_LEG);

    vm.prank(address(depositGateway));
    sm.release(IERC20(address(underlying)), GAS_LEG, RECIPIENT);

    assertEq(_query(FEE), 0);
  }

  function test_GivenNonGatewayCaller_WhenReleaseCalled_ThenUnauthorizedGatewayReverts() external {
    _fund(1000);

    vm.expectRevert(Errors.DepositSubsidyManager__UnauthorizedGateway.selector);
    sm.release(IERC20(address(underlying)), 100, RECIPIENT);
  }

  function test_GivenWrongToken_WhenReleaseCalled_ThenWrongTokenReverts() external {
    TestERC20 other = new TestERC20("Other", "OT", address(this));

    vm.prank(address(depositGateway));
    vm.expectRevert(Errors.DepositSubsidyManager__WrongToken.selector);
    sm.release(IERC20(address(other)), 100, RECIPIENT);
  }

  // ─── setDepositConfig ───

  function test_GivenOwner_WhenSetDepositConfig_ThenStores() external {
    vm.prank(OWNER);
    sm.setDepositConfig(FEE, 5e18, FEE);

    (uint128 approximateMinProfit, uint128 max, uint128 minFee) = sm.$depositConfig();
    assertEq(approximateMinProfit, FEE);
    assertEq(max, 5e18);
    assertEq(minFee, FEE);
  }

  function test_GivenNonOwner_WhenSetDepositConfig_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    sm.setDepositConfig(FEE, 5e18, FEE);
  }

  function test_GivenProfitAboveMinFee_WhenSetDepositConfig_ThenReverts() external {
    vm.prank(OWNER);
    vm.expectRevert(abi.encodeWithSelector(Errors.DepositSubsidyManager__ProfitExceedsMinFee.selector, FEE + 1, FEE));
    sm.setDepositConfig(FEE + 1, 5e18, FEE);
  }

  // ─── depositSubsidy: computation ───

  function test_GivenNoDepositConfig_WhenDepositSubsidyQueried_ThenZero() external {
    _fund(10e18);
    assertEq(_query(FEE), 0);
  }

  function test_GivenRealisticConfig_WhenDepositSubsidyQueried_ThenExactAmount() external {
    // Gas leg == GAS_LEG at the unit-fee basefee; +approximateMinProfit 1e17 −fee 1e17 cancels.
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), GAS_LEG);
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
    _newSm(address(feed));
    _setDeposit(FEE, 5e16); // clearly below the gas leg
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), 5e16);
  }

  function test_GivenMaxZero_WhenDepositSubsidyQueried_ThenZero() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, 0);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), 0);
  }

  function test_GivenNonStandardFeedDecimals_WhenDepositSubsidyQueried_ThenScaledByFeedDecimals() external {
    MockV3Aggregator feed18 = new MockV3Aggregator(18, 2500e18);
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed18));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), GAS_LEG);
  }

  function test_Given6DecimalToken_WhenDepositSubsidyQueried_ThenScaledByTokenDecimals() external {
    SixDecERC20 token6 = new SixDecERC20("Six", "S6", address(this));
    FakeDepositGateway gateway6 = new FakeDepositGateway(address(portal), IERC20(address(token6)));
    vm.fee(GAS_LEG_UNIT_FEE);
    sm = new DepositSubsidyManager(OWNER, IDepositGateway(address(gateway6)), AggregatorV3Interface(address(feed)));
    vm.prank(OWNER);
    sm.setDepositConfig(1e5, type(uint128).max, 1e5); // 0.1 of the 6-dec token
    token6.mint(address(sm), SWEEP_GAS + 10e6);

    // Same gas leg as the 18-dec case, scaled to the 6-dec token.
    assertEq(sm.depositSubsidy(address(portal), IERC20(address(token6)), 1e5), SWEEP_GAS);
  }

  // ─── depositSubsidy: budget rule (capped at balance) ───

  function test_GivenBudgetExactlyMatches_WhenDepositSubsidyQueried_ThenFullReturned() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max); // fee == target: the deterministic quote is the gas leg alone
    _fund(GAS_LEG);

    assertEq(_query(FEE), GAS_LEG);
  }

  function test_GivenBudgetOneShort_WhenDepositSubsidyQueried_ThenBalanceReturned() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG - 1);

    assertEq(_query(FEE), GAS_LEG - 1);
  }

  // ─── depositSubsidy: farming gate (fee below the profit target) ───

  function test_GivenFeeBelowMinProfit_WhenDepositSubsidyQueried_ThenZero() external {
    // Gas leg on and budget generous: the whole quote is refused, not just the profit slice.
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE - 1), 0);
    assertEq(_query(0), 0);
  }

  function test_GivenFeeAtMinProfit_WhenDepositSubsidyQueried_ThenQuoted() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    assertEq(_query(FEE), GAS_LEG);
  }

  // ─── depositSubsidy: gates ───

  function test_GivenWrongPortal_WhenDepositSubsidyQueried_ThenReverts() external {
    vm.expectRevert(Errors.DepositSubsidyManager__WrongPortal.selector);
    sm.depositSubsidy(address(0xDEAD), IERC20(address(underlying)), FEE);
  }

  function test_GivenTokenWithoutSweepGas_WhenDepositSubsidyQueried_ThenZero() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);
    TestERC20 other = new TestERC20("Other", "OT", address(this));

    assertEq(sm.depositSubsidy(address(portal), IERC20(address(other)), FEE), 0);
  }

  function test_GivenMainnetSwapRouteToken_WhenDepositSubsidyQueried_ThenHardcodedRouteGasPriced() external {
    // USDC/USDT match the hardcoded mainnet route gas by address alone — no code needs to live there.
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(10e18);
    IERC20 usdcAddr = IERC20(0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48);
    IERC20 usdtAddr = IERC20(0xdAC17F958D2ee523a2206206994597C13D831ec7);

    assertEq(sm.depositSubsidy(address(portal), usdcAddr, FEE), 210_000 * 1e12);
    assertEq(sm.depositSubsidy(address(portal), usdtAddr, FEE), 210_000 * 1e12);
  }

  // ─── depositSubsidy: price-feed validation (GK-840) ───

  function test_GivenNegativeFeedPrice_WhenDepositSubsidyQueried_ThenReturnsZero() external {
    vm.fee(GAS_LEG_UNIT_FEE); // a valid feed would yield GAS_LEG here
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    feed.setAnswer(-1);
    assertEq(_query(FEE), 0); // negative reading: no subsidy
  }

  function test_GivenStaleFeed_WhenDepositSubsidyQueried_ThenReturnsZero() external {
    vm.fee(GAS_LEG_UNIT_FEE); // a valid feed would yield GAS_LEG here
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    vm.warp(10 hours);
    feed.setUpdatedAt(block.timestamp - (1 hours + 1)); // one second past the max age
    assertEq(_query(FEE), 0); // stale reading: no subsidy
  }

  function test_GivenFeedExactlyAtMaxAge_WhenDepositSubsidyQueried_ThenAccepted() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(GAS_LEG + 10e18);

    vm.warp(10 hours);
    feed.setUpdatedAt(block.timestamp - 1 hours); // exactly the max age is still fresh
    assertEq(_query(FEE), GAS_LEG);
  }

  function test_GivenZeroFeedPrice_WhenDepositSubsidyQueried_ThenReturnsZero() external {
    // Zero is allowed. The gas leg becomes zero, and the fee covers the permitted profit target.
    vm.fee(GAS_LEG_UNIT_FEE); // basefee irrelevant once the price is zero
    _newSm(address(feed));
    vm.prank(OWNER);
    sm.setDepositConfig(FEE, type(uint128).max, FEE);
    _fund(10e18);

    feed.setAnswer(0);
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
    sm = new DepositSubsidyManager(OWNER, depositGateway, AggregatorV3Interface(_feed));
  }

  /// @dev Min fee mirrors the deploy default: the profit target.
  function _setDeposit(uint128 _approximateMinProfit, uint128 _max) internal {
    vm.prank(OWNER);
    sm.setDepositConfig(_approximateMinProfit, _max, _approximateMinProfit);
  }

  function _query(uint256 _fee) internal view returns (uint256) {
    return sm.depositSubsidy(address(portal), IERC20(address(underlying)), _fee);
  }
}
