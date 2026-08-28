// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {ProverSubsidyManager} from "@periphery/ProverSubsidyManager.sol";
import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@periphery/Errors.sol";

contract ProverSubsidyManagerTest is OxidePortalBase {
  ProverSubsidyManager internal manager;
  uint256 internal constant SUBSIDY_PER_CLAIM = 0.05 ether;

  function setUp() public override {
    super.setUp();
    manager = new ProverSubsidyManager(OWNER, address(portal));
    underlying.mint(address(manager), 1000 ether);
  }

  function test_GivenConstructed_ThenItUsesPortalUnderlying() external view {
    assertEq(manager.PORTAL(), address(portal));
    assertEq(address(manager.TOKEN()), address(underlying));
    assertEq(manager.owner(), OWNER);
  }

  function test_GivenZeroPortal_WhenConstructed_ThenItReverts() external {
    vm.expectRevert(Errors.ProverSubsidyManager__WrongPortal.selector);
    new ProverSubsidyManager(OWNER, address(0));
  }

  function test_GivenNonOwner_WhenSetSubsidyPerClaim_ThenItReverts() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    manager.setSubsidyPerClaim(SUBSIDY_PER_CLAIM);
  }

  function test_GivenConfiguredSubsidy_WhenQuoted_ThenItScalesWithClaimCount() external {
    vm.prank(OWNER);
    manager.setSubsidyPerClaim(SUBSIDY_PER_CLAIM);

    assertEq(manager.proverSubsidy(0), 0);
    assertEq(manager.proverSubsidy(3), 3 * SUBSIDY_PER_CLAIM);
  }

  function test_GivenInsufficientBalance_WhenQuoted_ThenItCapsAtTheReserve() external {
    vm.prank(OWNER);
    manager.setSubsidyPerClaim(SUBSIDY_PER_CLAIM);
    deal(address(underlying), address(manager), 2 * SUBSIDY_PER_CLAIM);

    assertEq(manager.proverSubsidy(2), 2 * SUBSIDY_PER_CLAIM);
    assertEq(manager.proverSubsidy(3), 2 * SUBSIDY_PER_CLAIM);
  }

  function test_GivenNonPortalCaller_WhenRelease_ThenItReverts() external {
    vm.expectRevert(Errors.ProverSubsidyManager__UnauthorizedPortal.selector);
    manager.release(1, address(this));
  }

  function test_GivenPortalCaller_WhenRelease_ThenItTransfers() external {
    address recipient = address(0xBEEF);
    vm.prank(address(portal));
    manager.release(1 ether, recipient);

    assertEq(underlying.balanceOf(recipient), 1 ether);
  }

  function test_GivenOwner_WhenDefund_ThenItTransfersTheReserve() external {
    uint256 reserve = underlying.balanceOf(address(manager));
    vm.prank(OWNER);
    manager.defund();

    assertEq(underlying.balanceOf(address(manager)), 0);
    assertEq(underlying.balanceOf(OWNER), reserve);
  }
}
