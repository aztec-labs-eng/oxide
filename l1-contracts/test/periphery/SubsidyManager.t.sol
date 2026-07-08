// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {SubsidyManager} from "@periphery/SubsidyManager.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxideTestERC20} from "@periphery/OxideTestERC20.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@periphery/Errors.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

/// @dev SubsidyManager's constructor only reads POOL() and UNDERLYING(); this stands in for a portal whose
///      underlying has different decimals than the fixture token.
contract FakeTippedPortal {
  address public immutable POOL;
  IERC20 public immutable UNDERLYING;

  constructor(address _pool, IERC20 _underlying) {
    POOL = _pool;
    UNDERLYING = _underlying;
  }
}

contract SubsidyManagerTest is OxidePortalBase {
  SubsidyManager internal sm;
  MockV3Aggregator internal feed;

  bytes4 internal constant SELECTOR_A = 0x11111111;
  bytes4 internal constant SELECTOR_B = 0x22222222;
  address internal constant RECIPIENT = address(0xBEEF);

  uint128 internal constant FEE = 1e5; // 0.1 of the 6-dec test token
  int256 internal constant ETH_USD = 2500e8; // Chainlink 8-dec answer
    // At 0.4 gwei basefee, the 8-dec 2500e8 feed and a 6-dec token make the gas leg equal CHEAPEST_SIPA_SWEEP_GAS
    // exactly.
  uint256 internal constant GAS_LEG_UNIT_FEE = 4e8;
  uint256 internal constant SWEEP_GAS = uint256(OxideConstants.CHEAPEST_SIPA_SWEEP_GAS);

  function setUp() public virtual override {
    super.setUp();
    sm = SubsidyManager(address(subsidyManager));
    feed = new MockV3Aggregator(8, ETH_USD);
  }

  // ─── constructor ───

  function test_GivenConstructed_ThenImmutablesDerivedFromPortal() external view {
    assertEq(sm.PORTAL(), address(portal));
    assertEq(sm.POOL(), address(pool));
    assertEq(address(sm.TOKEN()), address(underlying));
  }

  function test_GivenConstructed_ThenPriceFeedStored() external {
    SubsidyManager fresh = new SubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(feed)));
    assertEq(address(fresh.PRICE_FEED()), address(feed));
  }

  function test_GivenConstructed_ThenOwnerIsConstructorArg() external view {
    assertEq(sm.owner(), OWNER);
    assertTrue(OWNER != address(this));
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new SubsidyManager(address(0), address(portal), AggregatorV3Interface(address(feed)));
  }

  function test_GivenCodelessFeed_WhenConstructed_ThenReverts() external {
    vm.expectRevert(Errors.SubsidyManager__FeedWithoutCode.selector);
    new SubsidyManager(OWNER, address(portal), AggregatorV3Interface(makeAddr("eoa-feed")));

    vm.expectRevert(Errors.SubsidyManager__FeedWithoutCode.selector);
    new SubsidyManager(OWNER, address(portal), AggregatorV3Interface(address(0)));
  }

  // ─── setProcessorConfig / setProverConfig ───

  function test_GivenOwner_WhenSetProcessorConfig_ThenStores() external {
    vm.prank(OWNER);
    sm.setProcessorConfig(SELECTOR_A, 100, 200, 1000);

    (uint256 base, uint256 matchBps, uint256 max) = sm.$processorConfig(SELECTOR_A);
    assertEq(base, 100);
    assertEq(matchBps, 200);
    assertEq(max, 1000);
  }

  function test_GivenOwner_WhenSetProverConfig_ThenStores() external {
    vm.prank(OWNER);
    sm.setProverConfig(SELECTOR_A, 50, 300, 500);

    (uint256 base, uint256 matchBps, uint256 max) = sm.$proverConfig(SELECTOR_A);
    assertEq(base, 50);
    assertEq(matchBps, 300);
    assertEq(max, 500);
  }

  function test_GivenNonOwner_WhenSetProcessorConfig_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    sm.setProcessorConfig(SELECTOR_A, 100, 200, 1000);
  }

  function test_GivenNonOwner_WhenSetProverConfig_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    sm.setProverConfig(SELECTOR_A, 50, 300, 500);
  }

  // ─── computation: hybrid base + match capped at max ───

  function test_GivenZeroTip_WhenWithdrawalSubsidyQueried_ThenBaseReturned() external {
    _setProcessor(SELECTOR_A, 100, 1000, type(uint256).max);
    _fund(10_000);

    assertEq(subsidyManager.withdrawalSubsidy(address(portal), _ctx(SELECTOR_A, 0), 0), 100);
  }

  function test_GivenNonZeroTip_WhenWithdrawalSubsidyQueried_ThenBasePlusMatchReturned() external {
    // 1000 bps = 10% match on the tip
    _setProcessor(SELECTOR_A, 100, 1000, type(uint256).max);
    _fund(10_000);

    // base 100 + (tip 5000 * 1000 / 10_000) = 100 + 500 = 600
    assertEq(subsidyManager.withdrawalSubsidy(address(portal), _ctx(SELECTOR_A, 5000), 0), 600);
  }

  function test_GivenComputedExceedsMax_WhenWithdrawalSubsidyQueried_ThenCappedAtMax() external {
    _setProcessor(SELECTOR_A, 100, 1000, 300);
    _fund(10_000);

    // raw = 100 + 500 = 600; capped to max = 300
    assertEq(subsidyManager.withdrawalSubsidy(address(portal), _ctx(SELECTOR_A, 5000), 0), 300);
  }

  function test_GivenNoConfig_WhenWithdrawalSubsidyQueried_ThenZero() external {
    _fund(10_000);
    assertEq(subsidyManager.withdrawalSubsidy(address(portal), _ctx(SELECTOR_A, 5000), 0), 0);
  }

  // ─── budget rule (full-or-zero) ───

  function test_GivenBudgetExactlyMatches_WhenWithdrawalSubsidyQueried_ThenFullReturned() external {
    _setProcessor(SELECTOR_A, 100, 0, type(uint256).max);
    _fund(100);

    assertEq(subsidyManager.withdrawalSubsidy(address(portal), _ctx(SELECTOR_A, 0), 0), 100);
  }

  function test_GivenBudgetOneShort_WhenWithdrawalSubsidyQueried_ThenZeroReturned() external {
    _setProcessor(SELECTOR_A, 100, 0, type(uint256).max);
    _fund(99);

    assertEq(subsidyManager.withdrawalSubsidy(address(portal), _ctx(SELECTOR_A, 0), 0), 0);
  }

  function test_GivenAlreadyAllocatedSpillsBudget_WhenWithdrawalSubsidyQueried_ThenZero() external {
    _setProcessor(SELECTOR_A, 100, 0, type(uint256).max);
    _fund(150);
    // 51 already allocated + 100 computed = 151 > 150 available → zero
    assertEq(subsidyManager.withdrawalSubsidy(address(portal), _ctx(SELECTOR_A, 0), 51), 0);
  }

  function test_GivenAlreadyAllocatedFitsBudget_WhenWithdrawalSubsidyQueried_ThenComputedReturned() external {
    _setProcessor(SELECTOR_A, 100, 0, type(uint256).max);
    _fund(150);
    // 50 already allocated + 100 computed = 150 ≤ 150 available → granted
    assertEq(subsidyManager.withdrawalSubsidy(address(portal), _ctx(SELECTOR_A, 0), 50), 100);
  }

  // ─── role / selector separation ───

  function test_GivenProcessorConfigOnly_WhenProverSubsidyQueried_ThenZero() external {
    _setProcessor(SELECTOR_A, 100, 1000, type(uint256).max);
    _fund(10_000);

    assertEq(subsidyManager.proverSubsidy(address(portal), _ctx(SELECTOR_A, 5000), 0), 0);
  }

  function test_GivenSelectorConfiguredOnBothRoles_WhenQueried_ThenEachUsesOwnConfig() external {
    _setProcessor(SELECTOR_A, 100, 0, type(uint256).max);
    _setProver(SELECTOR_A, 50, 0, type(uint256).max);
    _fund(10_000);

    assertEq(subsidyManager.withdrawalSubsidy(address(portal), _ctx(SELECTOR_A, 0), 0), 100);
    assertEq(subsidyManager.proverSubsidy(address(portal), _ctx(SELECTOR_A, 0), 0), 50);
  }

  function test_GivenSelectorAUnconfigured_WhenQueriedWithDifferentSelector_ThenOnlyConfiguredOneReturns() external {
    _setProcessor(SELECTOR_A, 100, 0, type(uint256).max);
    _fund(10_000);

    assertEq(subsidyManager.withdrawalSubsidy(address(portal), _ctx(SELECTOR_A, 0), 0), 100);
    assertEq(subsidyManager.withdrawalSubsidy(address(portal), _ctx(SELECTOR_B, 0), 0), 0);
  }

  // ─── portal gate ───

  function test_GivenWrongPortal_WhenWithdrawalSubsidyQueried_ThenReverts() external {
    _setProcessor(SELECTOR_A, 100, 0, type(uint256).max);
    _fund(10_000);

    vm.expectRevert(Errors.SubsidyManager__WrongPortal.selector);
    subsidyManager.withdrawalSubsidy(address(0xDEAD), _ctx(SELECTOR_A, 0), 0);
  }

  function test_GivenWrongPortal_WhenProverSubsidyQueried_ThenReverts() external {
    _setProver(SELECTOR_A, 100, 0, type(uint256).max);
    _fund(10_000);

    vm.expectRevert(Errors.SubsidyManager__WrongPortal.selector);
    subsidyManager.proverSubsidy(address(0xDEAD), _ctx(SELECTOR_A, 0), 0);
  }

  // ─── release ───

  function test_GivenPoolCallerAndCorrectToken_WhenReleaseCalled_ThenTransfers() external {
    _fund(1000);

    vm.prank(address(pool));
    subsidyManager.release(IERC20(address(underlying)), 250, RECIPIENT);

    assertEq(underlying.balanceOf(RECIPIENT), 250);
    assertEq(underlying.balanceOf(address(sm)), 750);
  }

  function test_GivenNonPoolCaller_WhenReleaseCalled_ThenUnauthorizedPoolReverts() external {
    _fund(1000);

    vm.expectRevert(Errors.SubsidyManager__UnauthorizedPool.selector);
    subsidyManager.release(IERC20(address(underlying)), 100, RECIPIENT);
  }

  function test_GivenWrongToken_WhenReleaseCalled_ThenWrongTokenReverts() external {
    OxideTestERC20 other = new OxideTestERC20("Other", "OT", address(this));

    vm.prank(address(pool));
    vm.expectRevert(Errors.SubsidyManager__WrongToken.selector);
    subsidyManager.release(IERC20(address(other)), 100, RECIPIENT);
  }

  // ─── setDepositConfig ───

  function test_GivenOwner_WhenSetDepositConfig_ThenStores() external {
    vm.prank(OWNER);
    sm.setDepositConfig(FEE, 5e6);

    (uint128 approximateMinProfit, uint128 max) = sm.$depositConfig();
    assertEq(approximateMinProfit, FEE);
    assertEq(max, 5e6);
  }

  function test_GivenNonOwner_WhenSetDepositConfig_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    sm.setDepositConfig(FEE, 5e6);
  }

  // ─── depositSubsidy: computation ───

  function test_GivenNoDepositConfig_WhenDepositSubsidyQueried_ThenZero() external {
    _fund(10e6);
    assertEq(_query(FEE), 0);
  }

  function test_GivenRealisticConfig_WhenDepositSubsidyQueried_ThenExactAmount() external {
    // Gas leg == CHEAPEST_SIPA_SWEEP_GAS at the unit-fee basefee; +approximateMinProfit 1e5 −fee 1e5 cancels.
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(SWEEP_GAS + 10e6);

    assertEq(_query(FEE), SWEEP_GAS);
  }

  function test_GivenTargetAtOrBelowFee_WhenDepositSubsidyQueried_ThenZero() external {
    // Default zero basefee keeps the gas leg off.
    _newSm(address(feed));
    _setDeposit(FEE, type(uint128).max);
    _fund(10e6);

    assertEq(_query(FEE), 0); // target == fee
    assertEq(_query(FEE + 1), 0); // target < fee

    _setDeposit(FEE + 1, type(uint128).max);
    assertEq(_query(FEE), 1); // target one above fee
  }

  function test_GivenComputedExceedsMax_WhenDepositSubsidyQueried_ThenCappedAtMax() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, 50_000); // clearly below the CHEAPEST_SIPA_SWEEP_GAS gas leg
    _fund(SWEEP_GAS + 10e6);

    assertEq(_query(FEE), 50_000);
  }

  function test_GivenMaxZero_WhenDepositSubsidyQueried_ThenZero() external {
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed));
    _setDeposit(FEE, 0);
    _fund(SWEEP_GAS + 10e6);

    assertEq(_query(FEE), 0);
  }

  function test_GivenNonStandardFeedDecimals_WhenDepositSubsidyQueried_ThenScaledByFeedDecimals() external {
    MockV3Aggregator feed18 = new MockV3Aggregator(18, 2500e18);
    vm.fee(GAS_LEG_UNIT_FEE);
    _newSm(address(feed18));
    _setDeposit(FEE, type(uint128).max);
    _fund(SWEEP_GAS + 10e6);

    assertEq(_query(FEE), SWEEP_GAS);
  }

  function test_Given18DecimalToken_WhenDepositSubsidyQueried_ThenScaledByTokenDecimals() external {
    TestERC20 token18 = new TestERC20("Eighteen", "E18", address(this));
    FakeTippedPortal portal18 = new FakeTippedPortal(address(pool), IERC20(address(token18)));
    vm.fee(GAS_LEG_UNIT_FEE);
    sm = new SubsidyManager(OWNER, address(portal18), AggregatorV3Interface(address(feed)));
    vm.prank(OWNER);
    sm.setDepositConfig(1e17, type(uint128).max); // 0.1 of the 18-dec token
    token18.mint(address(sm), SWEEP_GAS * 1e12 + 10e18);

    // Same gas leg as the 6-dec case, scaled to the 18-dec token.
    assertEq(sm.depositSubsidy(address(portal18), IERC20(address(token18)), 1e17), SWEEP_GAS * 1e12);
  }

  // ─── depositSubsidy: budget rule (capped at balance) ───

  function test_GivenBudgetExactlyMatches_WhenDepositSubsidyQueried_ThenFullReturned() external {
    _setDeposit(2 * FEE, type(uint128).max); // gas leg off at the default zero basefee: deterministic subsidy = FEE
    _fund(FEE);

    assertEq(_query(FEE), FEE);
  }

  function test_GivenBudgetOneShort_WhenDepositSubsidyQueried_ThenBalanceReturned() external {
    _setDeposit(2 * FEE, type(uint128).max);
    _fund(FEE - 1);

    assertEq(_query(FEE), FEE - 1);
  }

  // ─── depositSubsidy: gates ───

  function test_GivenWrongPortal_WhenDepositSubsidyQueried_ThenReverts() external {
    vm.expectRevert(Errors.SubsidyManager__WrongPortal.selector);
    subsidyManager.depositSubsidy(address(0xDEAD), IERC20(address(underlying)), FEE);
  }

  function test_GivenWrongToken_WhenDepositSubsidyQueried_ThenReverts() external {
    OxideTestERC20 other = new OxideTestERC20("Other", "OT", address(this));

    vm.expectRevert(Errors.SubsidyManager__WrongToken.selector);
    subsidyManager.depositSubsidy(address(portal), IERC20(address(other)), FEE);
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

  function _setProcessor(bytes4 _selector, uint256 _base, uint256 _bps, uint256 _max) internal {
    vm.prank(OWNER);
    sm.setProcessorConfig(_selector, _base, _bps, _max);
  }

  function _setProver(bytes4 _selector, uint256 _base, uint256 _bps, uint256 _max) internal {
    vm.prank(OWNER);
    sm.setProverConfig(_selector, _base, _bps, _max);
  }

  /// @dev The price feed is an immutable, so varying it takes a fresh manager.
  function _newSm(address _feed) internal {
    sm = new SubsidyManager(OWNER, address(portal), AggregatorV3Interface(_feed));
  }

  function _setDeposit(uint128 _approximateMinProfit, uint128 _max) internal {
    vm.prank(OWNER);
    sm.setDepositConfig(_approximateMinProfit, _max);
  }

  function _query(uint256 _fee) internal view returns (uint256) {
    return sm.depositSubsidy(address(portal), IERC20(address(underlying)), _fee);
  }

  function _ctx(bytes4 _selector, uint256 _tip) internal pure returns (ITippedPortal.RewardContext memory) {
    return ITippedPortal.RewardContext({
      operationSelector: _selector, epochNumber: 0, checkpointNumber: 0, messageLeafIndex: 0, tip: _tip
    });
  }
}
