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
  uint128 internal constant TIP = 25e16;
  uint128 internal constant DEPOSIT_FEE = 1e18;

  address internal owner = makeAddr("owner");
  address internal funder = makeAddr("funder");
  address internal dai = makeAddr("dai");
  address internal usdc = makeAddr("usdc");

  ForwardingTable internal table;
  IOxidePortal internal daiPortal;
  IOxidePortal internal usdcPortal;

  function setUp() public {
    table = new ForwardingTable(owner, ROLLUP_VERSION, funder, _noRows());
    daiPortal = _portal(dai, ROLLUP_VERSION);
    usdcPortal = _portal(usdc, ROLLUP_VERSION);
  }

  function test_constructorListsTheInitialRows() public {
    IForwardingTable.InitialRow[] memory rows = new IForwardingTable.InitialRow[](2);
    rows[0] = IForwardingTable.InitialRow({token: dai, portal: daiPortal, tip: TIP, depositFee: DEPOSIT_FEE});
    rows[1] = IForwardingTable.InitialRow({token: usdc, portal: usdcPortal, tip: 1, depositFee: 0});

    vm.expectEmit();
    emit IForwardingTable.RowSet(dai, address(daiPortal), TIP, DEPOSIT_FEE);
    vm.expectEmit();
    emit IForwardingTable.RowSet(usdc, address(usdcPortal), 1, 0);
    ForwardingTable listed = new ForwardingTable(owner, ROLLUP_VERSION, funder, rows);

    (IOxidePortal portal, uint128 tip, uint128 depositFee, address beneficiary) = listed.rowFor(dai);
    assertEq(address(portal), address(daiPortal));
    assertEq(tip, TIP);
    assertEq(depositFee, DEPOSIT_FEE);
    assertEq(beneficiary, funder);
    (portal, tip, depositFee,) = listed.rowFor(usdc);
    assertEq(address(portal), address(usdcPortal));
    assertEq(tip, 1);
    assertEq(depositFee, 0);
    assertEq(listed.owner(), owner, "the owner is set at deploy, with no transfer");
  }

  function test_constructorRejectsAnInvalidInitialRow() public {
    IForwardingTable.InitialRow[] memory rows = new IForwardingTable.InitialRow[](2);
    rows[0] = IForwardingTable.InitialRow({token: dai, portal: daiPortal, tip: TIP, depositFee: DEPOSIT_FEE});
    rows[1] = IForwardingTable.InitialRow({token: dai, portal: usdcPortal, tip: TIP, depositFee: DEPOSIT_FEE});

    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotPortalUnderlying.selector, dai, usdc));
    new ForwardingTable(owner, ROLLUP_VERSION, funder, rows);
  }

  function test_constructorRejectsAnInitialRowWithZeroTip() public {
    IForwardingTable.InitialRow[] memory rows = new IForwardingTable.InitialRow[](1);
    rows[0] = IForwardingTable.InitialRow({token: dai, portal: daiPortal, tip: 0, depositFee: DEPOSIT_FEE});

    vm.expectRevert(Errors.ForwardingTable__ZeroTip.selector);
    new ForwardingTable(owner, ROLLUP_VERSION, funder, rows);
  }

  function test_constructorPinsRollupVersionOwnerAndBeneficiary() public view {
    assertEq(table.ROLLUP_VERSION(), ROLLUP_VERSION);
    assertEq(table.owner(), owner);
    assertEq(table.$beneficiary(), funder);
  }

  function test_constructorEmitsBeneficiaryUpdated() public {
    vm.expectEmit();
    emit IForwardingTable.BeneficiaryUpdated(address(0), funder);
    new ForwardingTable(owner, ROLLUP_VERSION, funder, _noRows());
  }

  function test_constructorRejectsZeroBeneficiary() public {
    vm.expectRevert(Errors.ForwardingTable__ZeroBeneficiary.selector);
    new ForwardingTable(owner, ROLLUP_VERSION, address(0), _noRows());
  }

  function test_constructorRejectsZeroOwner() public {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    new ForwardingTable(address(0), ROLLUP_VERSION, funder, _noRows());
  }

  function test_setRowListsAToken() public {
    vm.expectEmit();
    emit IForwardingTable.RowSet(dai, address(daiPortal), TIP, DEPOSIT_FEE);
    vm.prank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE);

    (IOxidePortal portal, uint128 tip, uint128 depositFee, address beneficiary) = table.rowFor(dai);
    assertEq(address(portal), address(daiPortal));
    assertEq(tip, TIP);
    assertEq(depositFee, DEPOSIT_FEE);
    assertEq(beneficiary, funder);
  }

  function test_rowsAreIndependentPerToken() public {
    vm.startPrank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE);
    table.setRow(usdc, usdcPortal, 1, 0);
    vm.stopPrank();

    (IOxidePortal portal, uint128 tip,,) = table.rowFor(dai);
    assertEq(address(portal), address(daiPortal));
    assertEq(tip, TIP);
    (portal, tip,,) = table.rowFor(usdc);
    assertEq(address(portal), address(usdcPortal));
    assertEq(tip, 1);
  }

  function test_setRowUpdatesAListedTokenAtOnce() public {
    IOxidePortal newPortal = _portal(dai, ROLLUP_VERSION);
    vm.startPrank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE);

    vm.expectEmit();
    emit IForwardingTable.RowSet(dai, address(newPortal), 2 * TIP, 0);
    table.setRow(dai, newPortal, 2 * TIP, 0);
    vm.stopPrank();

    (IOxidePortal portal, uint128 tip, uint128 depositFee,) = table.rowFor(dai);
    assertEq(address(portal), address(newPortal));
    assertEq(tip, 2 * TIP);
    assertEq(depositFee, 0);
  }

  function testFuzz_setRowStoresAnyAmounts(uint128 _tip, uint128 _depositFee) public {
    _tip = uint128(bound(_tip, 1, type(uint128).max));
    vm.prank(owner);
    table.setRow(dai, daiPortal, _tip, _depositFee);

    (, uint128 tip, uint128 depositFee,) = table.rowFor(dai);
    assertEq(tip, _tip);
    assertEq(depositFee, _depositFee);
  }

  function testFuzz_setRowRejectsNonOwner(address _caller) public {
    vm.assume(_caller != owner);
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, _caller));
    vm.prank(_caller);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE);
  }

  function test_setRowRejectsZeroPortal() public {
    vm.expectRevert(Errors.ForwardingTable__ZeroPortal.selector);
    vm.prank(owner);
    table.setRow(dai, IOxidePortal(address(0)), TIP, DEPOSIT_FEE);
  }

  function test_setRowRejectsZeroTip() public {
    vm.expectRevert(Errors.ForwardingTable__ZeroTip.selector);
    vm.prank(owner);
    table.setRow(dai, daiPortal, 0, DEPOSIT_FEE);
  }

  function test_setRowRejectsAPortalForAnotherToken() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotPortalUnderlying.selector, dai, usdc));
    vm.prank(owner);
    table.setRow(dai, usdcPortal, TIP, DEPOSIT_FEE);
  }

  function test_setRowRejectsAPortalOnAnotherRollupVersion() public {
    IOxidePortal stale = _portal(dai, ROLLUP_VERSION - 1);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.ForwardingTable__RollupVersionMismatch.selector, ROLLUP_VERSION - 1, ROLLUP_VERSION)
    );
    vm.prank(owner);
    table.setRow(dai, stale, TIP, DEPOSIT_FEE);
  }

  function test_rowForRejectsAnUnlistedToken() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, dai));
    table.rowFor(dai);
  }

  function test_removeRowDelistsAToken() public {
    vm.startPrank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE);

    vm.expectEmit();
    emit IForwardingTable.RowRemoved(dai);
    table.removeRow(dai);
    vm.stopPrank();

    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, dai));
    table.rowFor(dai);
  }

  function test_removedTokenCanBeListedAgain() public {
    vm.startPrank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE);
    table.removeRow(dai);
    table.setRow(dai, daiPortal, 2 * TIP, 0);
    vm.stopPrank();

    (, uint128 tip,,) = table.rowFor(dai);
    assertEq(tip, 2 * TIP);
  }

  function test_removeRowRejectsAnUnlistedToken() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, dai));
    vm.prank(owner);
    table.removeRow(dai);
  }

  function testFuzz_removeRowRejectsNonOwner(address _caller) public {
    vm.assume(_caller != owner);
    vm.prank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE);

    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, _caller));
    vm.prank(_caller);
    table.removeRow(dai);
  }

  function test_setBeneficiaryAppliesToEveryRow() public {
    address pool = makeAddr("pool");
    vm.startPrank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE);
    table.setRow(usdc, usdcPortal, TIP, DEPOSIT_FEE);

    vm.expectEmit();
    emit IForwardingTable.BeneficiaryUpdated(funder, pool);
    table.setBeneficiary(pool);
    vm.stopPrank();

    assertEq(table.$beneficiary(), pool);
    (,,, address beneficiary) = table.rowFor(dai);
    assertEq(beneficiary, pool);
    (,,, beneficiary) = table.rowFor(usdc);
    assertEq(beneficiary, pool);
  }

  function test_setBeneficiaryRejectsZero() public {
    vm.expectRevert(Errors.ForwardingTable__ZeroBeneficiary.selector);
    vm.prank(owner);
    table.setBeneficiary(address(0));
  }

  function testFuzz_setBeneficiaryRejectsNonOwner(address _caller) public {
    vm.assume(_caller != owner);
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, _caller));
    vm.prank(_caller);
    table.setBeneficiary(_caller);
  }

  function test_transferOwnershipHandsOverTheWrites() public {
    address multisig = makeAddr("multisig");
    vm.prank(owner);
    table.transferOwnership(multisig);

    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner));
    vm.prank(owner);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE);

    vm.prank(multisig);
    table.setRow(dai, daiPortal, TIP, DEPOSIT_FEE);
    (IOxidePortal portal,,,) = table.rowFor(dai);
    assertEq(address(portal), address(daiPortal));
  }

  function _noRows() internal pure returns (IForwardingTable.InitialRow[] memory) {
    return new IForwardingTable.InitialRow[](0);
  }

  function _portal(address _token, uint256 _version) internal returns (IOxidePortal) {
    return IOxidePortal(address(new MockPortal(IERC20(_token), _version)));
  }
}
