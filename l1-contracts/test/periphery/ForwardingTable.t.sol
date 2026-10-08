// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {ForwardingTable} from "@periphery/ForwardingTable.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";
import {Errors} from "@periphery/Errors.sol";
import {MockPortal} from "@test/mocks/MockPortal.sol";

contract ForwardingTableTest is Test {
  uint256 internal constant ROLLUP_VERSION = 7;
  uint256 internal constant TIP = 25e16;
  uint256 internal constant DEPOSIT_FEE = 1e18;
  uint256 internal constant WITHDRAWAL_FEE = 2e18;
  uint256 internal constant DELAY = 2 days;

  address internal owner = makeAddr("owner");
  address internal funder = makeAddr("funder");
  address internal dai = makeAddr("dai");
  address internal usdc = makeAddr("usdc");

  ForwardingTable internal table;
  ForwardingTable internal delayed;
  IOxidePortal internal daiPortal;
  IOxidePortal internal usdcPortal;

  function setUp() public {
    table = new ForwardingTable(owner, ROLLUP_VERSION, 0, funder);
    delayed = new ForwardingTable(owner, ROLLUP_VERSION, DELAY, funder);
    daiPortal = _portal(dai, ROLLUP_VERSION);
    usdcPortal = _portal(usdc, ROLLUP_VERSION);
  }

  function test_constructorPinsRollupVersionDelayOwnerAndBeneficiary() public view {
    assertEq(delayed.ROLLUP_VERSION(), ROLLUP_VERSION);
    assertEq(delayed.CHANGE_DELAY(), DELAY);
    assertEq(delayed.owner(), owner);
    assertEq(delayed.$beneficiary(), funder);
  }

  function test_constructorEmitsBeneficiaryUpdated() public {
    vm.expectEmit();
    emit IForwardingTable.BeneficiaryUpdated(address(0), funder);
    new ForwardingTable(owner, ROLLUP_VERSION, DELAY, funder);
  }

  function test_constructorRejectsZeroBeneficiary() public {
    vm.expectRevert(Errors.ForwardingTable__ZeroBeneficiary.selector);
    new ForwardingTable(owner, ROLLUP_VERSION, DELAY, address(0));
  }

  function test_constructorRejectsZeroOwner() public {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new ForwardingTable(address(0), ROLLUP_VERSION, DELAY, funder);
  }

  function test_setRowListsAToken() public {
    vm.expectEmit();
    emit IForwardingTable.RowSet(dai, address(daiPortal), TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
    vm.prank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);

    (IOxidePortal portal, uint256 tip, uint256 depositFee, uint256 withdrawalFee, address beneficiary) =
      table.rowFor(dai);
    assertEq(address(portal), address(daiPortal));
    assertEq(tip, TIP);
    assertEq(depositFee, DEPOSIT_FEE);
    assertEq(withdrawalFee, WITHDRAWAL_FEE);
    assertEq(beneficiary, funder);
  }

  function test_rowsAreIndependentPerToken() public {
    vm.startPrank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
    table.setRow(usdc, usdcPortal, 1, 0, 0);
    vm.stopPrank();

    (IOxidePortal portal, uint256 tip,,,) = table.rowFor(dai);
    assertEq(address(portal), address(daiPortal));
    assertEq(tip, TIP);
    (portal, tip,,,) = table.rowFor(usdc);
    assertEq(address(portal), address(usdcPortal));
    assertEq(tip, 1);
  }

  function test_setRowUpdatesAListedToken() public {
    IOxidePortal newPortal = _portal(dai, ROLLUP_VERSION);
    vm.startPrank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);

    vm.expectEmit();
    emit IForwardingTable.RowSet(dai, address(newPortal), 2 * TIP, 0, 0);
    table.setRow(dai, newPortal, 2 * TIP, 0, 0);
    vm.stopPrank();

    (IOxidePortal portal, uint256 tip, uint256 depositFee, uint256 withdrawalFee,) = table.rowFor(dai);
    assertEq(address(portal), address(newPortal));
    assertEq(tip, 2 * TIP);
    assertEq(depositFee, 0);
    assertEq(withdrawalFee, 0);
  }

  function testFuzz_setRowStoresAnyAmounts(uint256 tip, uint256 depositFee, uint256 withdrawalFee) public {
    tip = bound(tip, 1, type(uint256).max);
    vm.prank(owner);
    table.setRow(dai, daiPortal, tip, depositFee, withdrawalFee);

    (, uint256 storedTip, uint256 storedDepositFee, uint256 storedWithdrawalFee,) = table.rowFor(dai);
    assertEq(storedTip, tip);
    assertEq(storedDepositFee, depositFee);
    assertEq(storedWithdrawalFee, withdrawalFee);
  }

  function testFuzz_setRowRejectsNonOwner(address caller) public {
    vm.assume(caller != owner);
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, caller));
    vm.prank(caller);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
  }

  function test_setRowRejectsZeroPortal() public {
    vm.expectRevert(Errors.ForwardingTable__ZeroPortal.selector);
    vm.prank(owner);
    table.setRow(dai, IOxidePortal(address(0)), TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
  }

  function test_setRowRejectsZeroTip() public {
    vm.expectRevert(Errors.ForwardingTable__ZeroTip.selector);
    vm.prank(owner);
    table.setRow(dai, daiPortal, 0, DEPOSIT_FEE, WITHDRAWAL_FEE);
  }

  function test_setRowRejectsAPortalForAnotherToken() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotPortalUnderlying.selector, dai, usdc));
    vm.prank(owner);
    table.setRow(dai, usdcPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
  }

  function test_setRowRejectsAPortalOnAnotherRollupVersion() public {
    IOxidePortal stale = _portal(dai, ROLLUP_VERSION - 1);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.ForwardingTable__RollupVersionMismatch.selector, ROLLUP_VERSION - 1, ROLLUP_VERSION)
    );
    vm.prank(owner);
    table.setRow(dai, stale, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
  }

  function test_rowForRejectsAnUnlistedToken() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, dai));
    table.rowFor(dai);
  }

  function test_removeRowDelistsAToken() public {
    vm.startPrank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);

    vm.expectEmit();
    emit IForwardingTable.RowRemoved(dai);
    table.removeRow(dai);
    vm.stopPrank();

    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, dai));
    table.rowFor(dai);
  }

  function test_removeRowRejectsAnUnlistedToken() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, dai));
    vm.prank(owner);
    table.removeRow(dai);
  }

  function testFuzz_removeRowRejectsNonOwner(address caller) public {
    vm.assume(caller != owner);
    vm.prank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);

    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, caller));
    vm.prank(caller);
    table.removeRow(dai);
  }

  function test_setBeneficiaryAppliesToEveryRow() public {
    address pool = makeAddr("pool");
    vm.startPrank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
    table.setRow(usdc, usdcPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);

    vm.expectEmit();
    emit IForwardingTable.BeneficiaryUpdated(funder, pool);
    table.setBeneficiary(pool);
    vm.stopPrank();

    assertEq(table.$beneficiary(), pool);
    (,,,, address beneficiary) = table.rowFor(dai);
    assertEq(beneficiary, pool);
    (,,,, beneficiary) = table.rowFor(usdc);
    assertEq(beneficiary, pool);
  }

  function test_setBeneficiaryRejectsZero() public {
    vm.expectRevert(Errors.ForwardingTable__ZeroBeneficiary.selector);
    vm.prank(owner);
    table.setBeneficiary(address(0));
  }

  function testFuzz_setBeneficiaryRejectsNonOwner(address caller) public {
    vm.assume(caller != owner);
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, caller));
    vm.prank(caller);
    table.setBeneficiary(caller);
  }

  function test_transferOwnershipHandsOverTheWrites() public {
    address multisig = makeAddr("multisig");
    vm.prank(owner);
    table.transferOwnership(multisig);

    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner));
    vm.prank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);

    vm.prank(multisig);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
    (IOxidePortal portal,,,,) = table.rowFor(dai);
    assertEq(address(portal), address(daiPortal));
  }

  function test_delayedListingAppliesAtOnce() public {
    vm.expectEmit();
    emit IForwardingTable.RowSet(dai, address(daiPortal), TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
    vm.prank(owner);
    delayed.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);

    (IOxidePortal portal,,,,) = delayed.rowFor(dai);
    assertEq(address(portal), address(daiPortal));
    (, uint256 readyAt) = delayed.pendingRowFor(dai);
    assertEq(readyAt, 0);
  }

  function test_delayedUpdateQueuesAndAppliesAfterTheDelay() public {
    IOxidePortal newPortal = _portal(dai, ROLLUP_VERSION);
    vm.startPrank(owner);
    delayed.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);

    vm.expectEmit();
    emit IForwardingTable.RowChangeQueued(dai, address(newPortal), 2 * TIP, 0, 0, block.timestamp + DELAY);
    delayed.setRow(dai, newPortal, 2 * TIP, 0, 0);
    vm.stopPrank();

    (IOxidePortal portal, uint256 tip,,,) = delayed.rowFor(dai);
    assertEq(address(portal), address(daiPortal), "the current row stays until the change applies");
    assertEq(tip, TIP);
    (IForwardingTable.Row memory pending, uint256 readyAt) = delayed.pendingRowFor(dai);
    assertEq(address(pending.portal), address(newPortal));
    assertEq(readyAt, block.timestamp + DELAY);

    vm.warp(readyAt - 1);
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__ChangeNotReady.selector, readyAt));
    delayed.applyRowChange(dai);

    vm.warp(readyAt);
    vm.expectEmit();
    emit IForwardingTable.RowSet(dai, address(newPortal), 2 * TIP, 0, 0);
    vm.prank(makeAddr("anyone"));
    delayed.applyRowChange(dai);

    (portal, tip,,,) = delayed.rowFor(dai);
    assertEq(address(portal), address(newPortal));
    assertEq(tip, 2 * TIP);
    (, readyAt) = delayed.pendingRowFor(dai);
    assertEq(readyAt, 0);
  }

  function test_delayedUpdateReplacesAQueuedChange() public {
    vm.startPrank(owner);
    delayed.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
    delayed.setRow(dai, daiPortal, 2 * TIP, 0, 0);
    vm.warp(block.timestamp + 1 days);
    delayed.setRow(dai, daiPortal, 3 * TIP, 0, 0);
    vm.stopPrank();

    (IForwardingTable.Row memory pending, uint256 readyAt) = delayed.pendingRowFor(dai);
    assertEq(pending.tip, 3 * TIP);
    assertEq(readyAt, block.timestamp + DELAY, "a new change restarts the delay");
  }

  function test_applyRowChangeRejectsNoPendingChange() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__NoPendingRowChange.selector, dai));
    delayed.applyRowChange(dai);
  }

  function test_cancelRowChangeDropsTheQueuedChange() public {
    vm.startPrank(owner);
    delayed.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
    delayed.setRow(dai, daiPortal, 2 * TIP, 0, 0);

    vm.expectEmit();
    emit IForwardingTable.RowChangeCancelled(dai);
    delayed.cancelRowChange(dai);
    vm.stopPrank();

    vm.warp(block.timestamp + DELAY);
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__NoPendingRowChange.selector, dai));
    delayed.applyRowChange(dai);
    (, uint256 tip,,,) = delayed.rowFor(dai);
    assertEq(tip, TIP);
  }

  function testFuzz_cancelRowChangeRejectsNonOwner(address caller) public {
    vm.assume(caller != owner);
    vm.startPrank(owner);
    delayed.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
    delayed.setRow(dai, daiPortal, 2 * TIP, 0, 0);
    vm.stopPrank();

    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, caller));
    vm.prank(caller);
    delayed.cancelRowChange(dai);
  }

  function test_cancelRowChangeRejectsNoPendingChange() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__NoPendingRowChange.selector, dai));
    vm.prank(owner);
    delayed.cancelRowChange(dai);
  }

  function test_delayedRemovalAppliesAtOnceAndDropsTheQueuedChange() public {
    vm.startPrank(owner);
    delayed.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
    delayed.setRow(dai, daiPortal, 2 * TIP, 0, 0);
    delayed.removeRow(dai);
    vm.stopPrank();

    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, dai));
    delayed.rowFor(dai);
    vm.warp(block.timestamp + DELAY);
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__NoPendingRowChange.selector, dai));
    delayed.applyRowChange(dai);
  }

  function test_delayedRelistingAfterRemovalWaitsForTheDelay() public {
    IOxidePortal newPortal = _portal(dai, ROLLUP_VERSION);
    vm.startPrank(owner);
    delayed.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
    delayed.removeRow(dai);
    assertTrue(delayed.$everListed(dai), "a removal does not reset the listing record");

    vm.expectEmit();
    emit IForwardingTable.RowChangeQueued(dai, address(newPortal), 2 * TIP, 0, 0, block.timestamp + DELAY);
    delayed.setRow(dai, newPortal, 2 * TIP, 0, 0);
    vm.stopPrank();

    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, dai));
    delayed.rowFor(dai);

    vm.warp(block.timestamp + DELAY);
    delayed.applyRowChange(dai);
    (IOxidePortal portal, uint256 tip,,,) = delayed.rowFor(dai);
    assertEq(address(portal), address(newPortal));
    assertEq(tip, 2 * TIP);
  }

  function test_relistingAfterRemovalAppliesAtOnceWithoutADelay() public {
    vm.startPrank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
    table.removeRow(dai);
    table.setRow(dai, daiPortal, 2 * TIP, 0, 0);
    vm.stopPrank();

    (, uint256 tip,,,) = table.rowFor(dai);
    assertEq(tip, 2 * TIP);
  }

  function test_everListedIsFalseBeforeTheFirstListing() public {
    assertFalse(delayed.$everListed(dai));
    vm.prank(owner);
    delayed.setRow(dai, daiPortal, TIP, DEPOSIT_FEE, WITHDRAWAL_FEE);
    assertTrue(delayed.$everListed(dai));
  }

  function test_delayedBeneficiaryChangeQueuesAndAppliesAfterTheDelay() public {
    address pool = makeAddr("pool");
    vm.expectEmit();
    emit IForwardingTable.BeneficiaryChangeQueued(pool, block.timestamp + DELAY);
    vm.prank(owner);
    delayed.setBeneficiary(pool);

    assertEq(delayed.$beneficiary(), funder);
    (address queued, uint256 readyAt) = delayed.pendingBeneficiary();
    assertEq(queued, pool);
    assertEq(readyAt, block.timestamp + DELAY);

    vm.warp(readyAt - 1);
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__ChangeNotReady.selector, readyAt));
    delayed.applyBeneficiaryChange();

    vm.warp(readyAt);
    vm.expectEmit();
    emit IForwardingTable.BeneficiaryUpdated(funder, pool);
    vm.prank(makeAddr("anyone"));
    delayed.applyBeneficiaryChange();

    assertEq(delayed.$beneficiary(), pool);
    (, readyAt) = delayed.pendingBeneficiary();
    assertEq(readyAt, 0);
  }

  function test_delayedSetBeneficiaryRejectsZero() public {
    vm.expectRevert(Errors.ForwardingTable__ZeroBeneficiary.selector);
    vm.prank(owner);
    delayed.setBeneficiary(address(0));
  }

  function test_applyBeneficiaryChangeRejectsNoPendingChange() public {
    vm.expectRevert(Errors.ForwardingTable__NoPendingBeneficiaryChange.selector);
    delayed.applyBeneficiaryChange();
  }

  function test_cancelBeneficiaryChangeDropsTheQueuedChange() public {
    address pool = makeAddr("pool");
    vm.startPrank(owner);
    delayed.setBeneficiary(pool);

    vm.expectEmit();
    emit IForwardingTable.BeneficiaryChangeCancelled(pool);
    delayed.cancelBeneficiaryChange();
    vm.stopPrank();

    vm.warp(block.timestamp + DELAY);
    vm.expectRevert(Errors.ForwardingTable__NoPendingBeneficiaryChange.selector);
    delayed.applyBeneficiaryChange();
    assertEq(delayed.$beneficiary(), funder);
  }

  function testFuzz_cancelBeneficiaryChangeRejectsNonOwner(address caller) public {
    vm.assume(caller != owner);
    vm.prank(owner);
    delayed.setBeneficiary(makeAddr("pool"));

    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, caller));
    vm.prank(caller);
    delayed.cancelBeneficiaryChange();
  }

  function test_cancelBeneficiaryChangeRejectsNoPendingChange() public {
    vm.expectRevert(Errors.ForwardingTable__NoPendingBeneficiaryChange.selector);
    vm.prank(owner);
    delayed.cancelBeneficiaryChange();
  }

  function _portal(address token, uint256 version) internal returns (IOxidePortal) {
    return IOxidePortal(address(new MockPortal(IERC20(token), version)));
  }
}
