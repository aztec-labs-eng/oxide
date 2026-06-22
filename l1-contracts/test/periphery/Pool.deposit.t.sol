// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxideTestERC20} from "@periphery/OxideTestERC20.sol";
import {Pool} from "@periphery/Pool.sol";

import {TEEPortalBase} from "@test/core/TEEPortalBase.t.sol";

/// @notice Pool's deposit entrypoint forwards the full swept balance into the registered Portal
///         (bare forwarder; tip/subsidy land in GK-713). Exercises the real `TEEPortal.deposit`
///         rail so the Pool→Portal escrow handoff is covered end to end.
contract PoolDepositTest is TEEPortalBase {
  address internal depositor = makeAddr("depositor");
  address internal relayer = makeAddr("relayer");
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;

  function setUp() public override {
    super.setUp();
    _initialize();
    underlying.mint(depositor, DEPOSIT_AMOUNT);
    vm.prank(depositor);
    underlying.approve(address(pool), type(uint256).max);
  }

  function test_tippedDepositForwardsFullBalanceToPortal() external {
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.prank(depositor);
    (,, uint256 forwardedAmount) =
      pool.tippedDeposit(address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(subsidyManager));

    assertEq(forwardedAmount, DEPOSIT_AMOUNT);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT);
    // Nothing lingers in the pool or the depositor — the bare forwarder keeps no fee.
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(depositor), 0);
  }

  function test_tippedDepositRevertsForUnregisteredToken() external {
    OxideTestERC20 other = new OxideTestERC20("Other", "OTH", address(this));
    other.mint(depositor, DEPOSIT_AMOUNT);
    vm.prank(depositor);
    other.approve(address(pool), type(uint256).max);

    vm.expectRevert(abi.encodeWithSelector(Pool.NoPortalForToken.selector, address(other)));
    vm.prank(depositor);
    pool.tippedDeposit(address(other), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(subsidyManager));
  }

  function test_rollupVersionMatchesPinnedRollup() external view {
    assertEq(pool.rollupVersion(), ROLLUP_VERSION);
  }
}
