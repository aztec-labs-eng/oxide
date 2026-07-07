// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {SubsidyManager} from "@periphery/SubsidyManager.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxideTestERC20} from "@periphery/OxideTestERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@periphery/Errors.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

contract SubsidyManagerTest is OxidePortalBase {
  SubsidyManager internal sm;
  MockV3Aggregator internal feed;

  bytes4 internal constant SELECTOR_A = 0x11111111;
  bytes4 internal constant SELECTOR_B = 0x22222222;
  address internal constant RECIPIENT = address(0xBEEF);

  uint256 internal constant FEE = 1e5; // 0.1 USD in 6-dec units
  int256 internal constant ETH_USD = 2500e8; // Chainlink 8-dec answer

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

  function test_GivenConstructed_ThenDepositImmutablesStored() external {
    SubsidyManager fresh = new SubsidyManager(OWNER, address(portal), 400_000, AggregatorV3Interface(address(feed)));
    assertEq(fresh.SWEEP_GAS(), 400_000);
    assertEq(address(fresh.PRICE_FEED()), address(feed));
  }

  function test_GivenConstructed_ThenOwnerIsConstructorArg() external view {
    assertEq(sm.owner(), OWNER);
    assertTrue(OWNER != address(this));
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new SubsidyManager(address(0), address(portal), 0, AggregatorV3Interface(address(0)));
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
    sm.setDepositConfig(2 gwei, FEE, 5e6);

    (uint256 priorityFee, uint256 minProfit, uint256 max) = sm.$depositConfig();
    assertEq(priorityFee, 2 gwei);
    assertEq(minProfit, FEE);
    assertEq(max, 5e6);
  }

  function test_GivenNonOwner_WhenSetDepositConfig_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    sm.setDepositConfig(2 gwei, FEE, 5e6);
  }

  // ─── depositSubsidy: computation ───

  function test_GivenNoDepositConfig_WhenDepositSubsidyQueried_ThenZero() external {
    _fund(10e6);
    assertEq(_query(FEE), 0);
  }

  function test_GivenRealisticConfig_WhenDepositSubsidyQueried_ThenExactAmount() external {
    // 1M gas at (100 + 2) gwei = 0.102 ETH; at $2,500/ETH = $255 = 255e6; +minProfit 1e5 −fee 1e5 = 255e6.
    vm.fee(100 gwei);
    _newSm(1_000_000, address(feed));
    _setDeposit(2 gwei, FEE, type(uint256).max);
    _fund(300e6);

    assertEq(_query(FEE), 255e6);
  }

  function test_GivenZeroPriorityFee_WhenDepositSubsidyQueried_ThenBasefeeOnly() external {
    vm.fee(100 gwei);
    _newSm(1_000_000, address(feed));
    _setDeposit(0, FEE, type(uint256).max);
    _fund(300e6);

    assertEq(_query(FEE), 250e6);
  }

  function test_GivenTargetAtOrBelowFee_WhenDepositSubsidyQueried_ThenZero() external {
    _newSm(0, address(0));
    _setDeposit(0, FEE, type(uint256).max);
    _fund(10e6);

    assertEq(_query(FEE), 0); // target == fee
    assertEq(_query(FEE + 1), 0); // target < fee

    _setDeposit(0, FEE + 1, type(uint256).max);
    assertEq(_query(FEE), 1); // target one above fee
  }

  function test_GivenComputedExceedsMax_WhenDepositSubsidyQueried_ThenCappedAtMax() external {
    vm.fee(100 gwei);
    _newSm(1_000_000, address(feed));
    _setDeposit(2 gwei, FEE, 50e6);
    _fund(300e6);

    assertEq(_query(FEE), 50e6);
  }

  function test_GivenMaxZero_WhenDepositSubsidyQueried_ThenZero() external {
    vm.fee(100 gwei);
    _newSm(1_000_000, address(feed));
    _setDeposit(2 gwei, FEE, 0);
    _fund(300e6);

    assertEq(_query(FEE), 0);
  }

  function test_GivenNonStandardFeedDecimals_WhenDepositSubsidyQueried_ThenScaledByFeedDecimals() external {
    MockV3Aggregator feed18 = new MockV3Aggregator(18, 2500e18);
    vm.fee(100 gwei);
    _newSm(1_000_000, address(feed18));
    _setDeposit(2 gwei, FEE, type(uint256).max);
    _fund(300e6);

    assertEq(_query(FEE), 255e6);
  }

  // ─── depositSubsidy: feed failure matrix (gas leg degrades to 0, never reverts) ───

  function test_GivenUnsetFeed_WhenDepositSubsidyQueried_ThenGasLegZero() external {
    vm.fee(100 gwei);
    _newSm(1_000_000, address(0));
    _setDeposit(2 gwei, 2 * FEE, type(uint256).max);
    _fund(10e6);

    assertEq(_query(FEE), FEE); // minProfit − fee only
  }

  function test_GivenStaleFeed_WhenDepositSubsidyQueried_ThenGasLegZero() external {
    vm.warp(30 days);
    feed.setAnswer(ETH_USD, block.timestamp - sm.PRICE_MAX_AGE() - 1);
    vm.fee(100 gwei);
    _newSm(1_000_000, address(feed));
    _setDeposit(2 gwei, 2 * FEE, type(uint256).max);
    _fund(300e6);

    assertEq(_query(FEE), FEE);

    feed.setAnswer(ETH_USD, block.timestamp - sm.PRICE_MAX_AGE());
    assertEq(_query(FEE), 255e6 + FEE); // exactly at the age bound is still fresh
  }

  function test_GivenFutureTimestampFeed_WhenDepositSubsidyQueried_ThenGasLegZero() external {
    feed.setAnswer(ETH_USD, block.timestamp + 1);
    vm.fee(100 gwei);
    _newSm(1_000_000, address(feed));
    _setDeposit(2 gwei, 2 * FEE, type(uint256).max);
    _fund(10e6);

    assertEq(_query(FEE), FEE);
  }

  function test_GivenNonPositiveAnswer_WhenDepositSubsidyQueried_ThenGasLegZero() external {
    vm.fee(100 gwei);
    _newSm(1_000_000, address(feed));
    _setDeposit(2 gwei, 2 * FEE, type(uint256).max);
    _fund(10e6);

    feed.setAnswer(0, block.timestamp);
    assertEq(_query(FEE), FEE);

    feed.setAnswer(-1, block.timestamp);
    assertEq(_query(FEE), FEE);
  }

  function test_GivenRevertingFeed_WhenDepositSubsidyQueried_ThenGasLegZero() external {
    feed.setReverting(true);
    vm.fee(100 gwei);
    _newSm(1_000_000, address(feed));
    _setDeposit(2 gwei, 2 * FEE, type(uint256).max);
    _fund(10e6);

    assertEq(_query(FEE), FEE);
  }

  function test_GivenFeedWithoutCode_WhenDepositSubsidyQueried_ThenGasLegZero() external {
    vm.fee(100 gwei);
    _newSm(1_000_000, makeAddr("eoa-feed"));
    _setDeposit(2 gwei, 2 * FEE, type(uint256).max);
    _fund(10e6);

    assertEq(_query(FEE), FEE);
  }

  // ─── depositSubsidy: budget rule (full-or-zero) ───

  function test_GivenBudgetExactlyMatches_WhenDepositSubsidyQueried_ThenFullReturned() external {
    _setDeposit(0, 2 * FEE, type(uint256).max); // gas leg off on the fixture manager: deterministic subsidy = FEE
    _fund(FEE);

    assertEq(_query(FEE), FEE);
  }

  function test_GivenBudgetOneShort_WhenDepositSubsidyQueried_ThenZeroReturned() external {
    _setDeposit(0, 2 * FEE, type(uint256).max);
    _fund(FEE - 1);

    assertEq(_query(FEE), 0);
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

  /// @dev The gas-leg inputs (sweep gas, price feed) are immutables, so varying them takes a fresh manager.
  function _newSm(uint256 _sweepGas, address _feed) internal {
    sm = new SubsidyManager(OWNER, address(portal), _sweepGas, AggregatorV3Interface(_feed));
  }

  function _setDeposit(uint256 _priorityFee, uint256 _minProfit, uint256 _max) internal {
    vm.prank(OWNER);
    sm.setDepositConfig(_priorityFee, _minProfit, _max);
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
