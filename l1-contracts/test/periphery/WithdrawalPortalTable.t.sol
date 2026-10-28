// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {WithdrawalPortalTable} from "@periphery/WithdrawalPortalTable.sol";
import {IWithdrawalPortalTable} from "@periphery/interfaces/IWithdrawalPortalTable.sol";
import {Errors} from "@periphery/Errors.sol";
import {MockPortal} from "@test/mocks/MockPortal.sol";

contract WithdrawalPortalTableTest is Test {
  uint128 internal constant FEE = 3e18;

  address internal owner = makeAddr("owner");
  address internal pool = makeAddr("pool");
  address internal dai = makeAddr("dai");
  address internal usdc = makeAddr("usdc");

  WithdrawalPortalTable internal table;
  IOxidePortal internal daiPortal;
  IOxidePortal internal usdcPortal;

  function setUp() public {
    table = new WithdrawalPortalTable(owner, pool, _noRows());
    daiPortal = _portal(dai);
    usdcPortal = _portal(usdc);
  }

  function test_constructorListsTheInitialRows() public {
    IWithdrawalPortalTable.InitialRow[] memory rows = new IWithdrawalPortalTable.InitialRow[](2);
    rows[0] = IWithdrawalPortalTable.InitialRow({portal: daiPortal, fee: FEE});
    rows[1] = IWithdrawalPortalTable.InitialRow({portal: usdcPortal, fee: 0});

    vm.expectEmit();
    emit IWithdrawalPortalTable.BeneficiaryUpdated(address(0), pool);
    vm.expectEmit();
    emit IWithdrawalPortalTable.RowAdded(address(daiPortal), FEE);
    vm.expectEmit();
    emit IWithdrawalPortalTable.RowAdded(address(usdcPortal), 0);
    WithdrawalPortalTable listed = new WithdrawalPortalTable(owner, pool, rows);

    (uint128 fee, address beneficiary) = listed.rowFor(daiPortal);
    assertEq(fee, FEE);
    assertEq(beneficiary, pool);
    (fee, beneficiary) = listed.rowFor(usdcPortal);
    assertEq(fee, 0);
    assertEq(beneficiary, pool);
  }

  function test_constructorRejectsADuplicateInitialRow() public {
    IWithdrawalPortalTable.InitialRow[] memory rows = new IWithdrawalPortalTable.InitialRow[](2);
    rows[0] = IWithdrawalPortalTable.InitialRow({portal: daiPortal, fee: FEE});
    rows[1] = IWithdrawalPortalTable.InitialRow({portal: daiPortal, fee: FEE});

    vm.expectRevert(abi.encodeWithSelector(Errors.WithdrawalPortalTable__PortalAlreadyListed.selector, daiPortal));
    new WithdrawalPortalTable(owner, pool, rows);
  }

  function test_constructorRejectsZeroBeneficiary() public {
    vm.expectRevert(Errors.WithdrawalPortalTable__ZeroBeneficiary.selector);
    new WithdrawalPortalTable(owner, address(0), _noRows());
  }

  function test_addRowListsAPortal() public {
    vm.expectEmit();
    emit IWithdrawalPortalTable.RowAdded(address(daiPortal), FEE);
    vm.prank(owner);
    table.addRow(daiPortal, FEE);

    (uint128 fee, address beneficiary) = table.rowFor(daiPortal);
    assertEq(fee, FEE);
    assertEq(beneficiary, pool);
  }

  function test_addRowRejectsAListedPortal() public {
    vm.startPrank(owner);
    table.addRow(daiPortal, FEE);

    vm.expectRevert(abi.encodeWithSelector(Errors.WithdrawalPortalTable__PortalAlreadyListed.selector, daiPortal));
    table.addRow(daiPortal, 2 * FEE);
    vm.stopPrank();

    (uint128 fee,) = table.rowFor(daiPortal);
    assertEq(fee, FEE, "the row keeps its first fee");
  }

  function test_addRowRejectsZeroPortal() public {
    vm.prank(owner);
    vm.expectRevert(Errors.WithdrawalPortalTable__ZeroPortal.selector);
    table.addRow(IOxidePortal(address(0)), FEE);
  }

  function test_addRowRejectsANonOwner() public {
    address stranger = makeAddr("stranger");

    vm.prank(stranger);
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
    table.addRow(daiPortal, FEE);
  }

  function test_rowForRejectsAnUnlistedPortal() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.WithdrawalPortalTable__PortalNotListed.selector, daiPortal));
    table.rowFor(daiPortal);
  }

  function test_setBeneficiaryAppliesToEveryRow() public {
    address next = makeAddr("nextPool");
    vm.startPrank(owner);
    table.addRow(daiPortal, FEE);
    table.addRow(usdcPortal, 0);

    vm.expectEmit();
    emit IWithdrawalPortalTable.BeneficiaryUpdated(pool, next);
    table.setBeneficiary(next);
    vm.stopPrank();

    (, address beneficiary) = table.rowFor(daiPortal);
    assertEq(beneficiary, next);
    (, beneficiary) = table.rowFor(usdcPortal);
    assertEq(beneficiary, next);
    assertEq(table.$beneficiary(), next);
  }

  function test_setBeneficiaryRejectsZero() public {
    vm.prank(owner);
    vm.expectRevert(Errors.WithdrawalPortalTable__ZeroBeneficiary.selector);
    table.setBeneficiary(address(0));
  }

  function test_setBeneficiaryRejectsANonOwner() public {
    address stranger = makeAddr("stranger");

    vm.prank(stranger);
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
    table.setBeneficiary(stranger);
  }

  function _noRows() internal pure returns (IWithdrawalPortalTable.InitialRow[] memory) {
    return new IWithdrawalPortalTable.InitialRow[](0);
  }

  function _portal(address _token) internal returns (IOxidePortal) {
    return IOxidePortal(address(new MockPortal(IERC20(_token), 1)));
  }
}
