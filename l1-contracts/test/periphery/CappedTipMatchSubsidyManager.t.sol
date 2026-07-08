// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {CappedTipMatchSubsidyManager} from "@periphery/CappedTipMatchSubsidyManager.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {OxideTestERC20} from "@periphery/OxideTestERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@periphery/Errors.sol";

contract CappedTipMatchSubsidyManagerTest is OxidePortalBase {
  CappedTipMatchSubsidyManager internal sm;

  bytes4 internal constant SELECTOR_A = 0x11111111;
  bytes4 internal constant SELECTOR_B = 0x22222222;
  address internal constant RECIPIENT = address(0xBEEF);

  function setUp() public virtual override {
    super.setUp();
    sm = CappedTipMatchSubsidyManager(address(subsidyManager));
  }

  // ─── constructor ───

  function test_GivenConstructed_ThenImmutablesDerivedFromPortal() external view {
    assertEq(sm.PORTAL(), address(portal));
    assertEq(sm.POOL(), address(pool));
    assertEq(address(sm.TOKEN()), address(underlying));
  }

  function test_GivenConstructed_ThenOwnerIsConstructorArg() external view {
    assertEq(sm.owner(), OWNER);
    assertTrue(OWNER != address(this));
  }

  function test_GivenZeroOwner_WhenConstructed_ThenReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new CappedTipMatchSubsidyManager(address(0), address(portal));
  }

  // ─── setProcessorConfig / setProverConfig ───

  function test_GivenOwner_WhenSetProcessorConfig_ThenStoresAndEmits() external {
    vm.expectEmit(true, true, true, true, address(sm));
    emit CappedTipMatchSubsidyManager.ProcessorConfigSet(SELECTOR_A, 100, 200, 1000);

    vm.prank(OWNER);
    sm.setProcessorConfig(SELECTOR_A, 100, 200, 1000);

    (uint256 base, uint256 matchBps, uint256 max) = sm.$processorConfig(SELECTOR_A);
    assertEq(base, 100);
    assertEq(matchBps, 200);
    assertEq(max, 1000);
  }

  function test_GivenOwner_WhenSetProverConfig_ThenStoresAndEmits() external {
    vm.expectEmit(true, true, true, true, address(sm));
    emit CappedTipMatchSubsidyManager.ProverConfigSet(SELECTOR_A, 50, 300, 500);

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

    vm.expectRevert(Errors.CappedTipMatchSubsidyManager__WrongPortal.selector);
    subsidyManager.withdrawalSubsidy(address(0xDEAD), _ctx(SELECTOR_A, 0), 0);
  }

  function test_GivenWrongPortal_WhenProverSubsidyQueried_ThenReverts() external {
    _setProver(SELECTOR_A, 100, 0, type(uint256).max);
    _fund(10_000);

    vm.expectRevert(Errors.CappedTipMatchSubsidyManager__WrongPortal.selector);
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

    vm.expectRevert(Errors.CappedTipMatchSubsidyManager__UnauthorizedPool.selector);
    subsidyManager.release(IERC20(address(underlying)), 100, RECIPIENT);
  }

  function test_GivenWrongToken_WhenReleaseCalled_ThenWrongTokenReverts() external {
    OxideTestERC20 other = new OxideTestERC20("Other", "OT", address(this));

    vm.prank(address(pool));
    vm.expectRevert(Errors.CappedTipMatchSubsidyManager__WrongToken.selector);
    subsidyManager.release(IERC20(address(other)), 100, RECIPIENT);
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

  function _ctx(bytes4 _selector, uint256 _tip) internal pure returns (ITippedPortal.RewardContext memory) {
    return ITippedPortal.RewardContext({
      operationSelector: _selector,
      epochNumber: 0,
      checkpointNumber: 0,
      messageLeafIndex: 0,
      pathLength: 0,
      tip: _tip,
      policyData: ""
    });
  }
}
