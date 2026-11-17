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
  uint128 internal constant SWEEP_TIP = 25e16;
  uint128 internal constant BENEFICIARY_FEE = 1e18;

  address internal constant DEPOSIT_FACTORY = address(0xD1);
  address internal constant REGISTRATION_FACTORY = address(0xD2);
  address internal constant ADD_PASSKEY_FACTORY = address(0xD4);

  address internal owner = makeAddr("owner");
  address internal funder = makeAddr("funder");
  address internal dai = makeAddr("dai");
  address internal usdc = makeAddr("usdc");

  ForwardingTable internal table;
  IOxidePortal internal daiPortal;
  IOxidePortal internal usdcPortal;

  function setUp() public {
    table = _deploy(owner, funder, _noRows());
    daiPortal = _portal(dai, ROLLUP_VERSION);
    usdcPortal = _portal(usdc, ROLLUP_VERSION);
  }

  function test_constructorListsTheInitialRows() public {
    IForwardingTable.FactoryFees[] memory daiFees = new IForwardingTable.FactoryFees[](2);
    daiFees[0] = IForwardingTable.FactoryFees({
      sipaFactory: DEPOSIT_FACTORY, beneficiaryFee: BENEFICIARY_FEE, sweepTip: SWEEP_TIP
    });
    daiFees[1] =
      IForwardingTable.FactoryFees({sipaFactory: REGISTRATION_FACTORY, beneficiaryFee: 0, sweepTip: 2 * SWEEP_TIP});
    IForwardingTable.FactoryFees[] memory usdcFees = _one(DEPOSIT_FACTORY, 0, 1);
    IForwardingTable.InitialRow[] memory rows = new IForwardingTable.InitialRow[](2);
    rows[0] = IForwardingTable.InitialRow({token: dai, portal: daiPortal, factories: daiFees});
    rows[1] = IForwardingTable.InitialRow({token: usdc, portal: usdcPortal, factories: usdcFees});

    vm.expectEmit();
    emit IForwardingTable.RowAdded(dai, address(daiPortal), daiFees);
    vm.expectEmit();
    emit IForwardingTable.RowAdded(usdc, address(usdcPortal), usdcFees);
    ForwardingTable listed = _deploy(owner, funder, rows);

    (IOxidePortal portal, address beneficiary, uint128 beneficiaryFee, uint128 sweepTip) =
      listed.rowFor(dai, DEPOSIT_FACTORY);
    assertEq(address(portal), address(daiPortal));
    assertEq(beneficiary, funder);
    assertEq(beneficiaryFee, BENEFICIARY_FEE);
    assertEq(sweepTip, SWEEP_TIP);
    (,, beneficiaryFee, sweepTip) = listed.rowFor(dai, REGISTRATION_FACTORY);
    assertEq(beneficiaryFee, 0);
    assertEq(sweepTip, 2 * SWEEP_TIP);
    (portal,, beneficiaryFee, sweepTip) = listed.rowFor(usdc, DEPOSIT_FACTORY);
    assertEq(address(portal), address(usdcPortal));
    assertEq(beneficiaryFee, 0);
    assertEq(sweepTip, 1);
    assertEq(listed.owner(), owner, "the owner is set at deploy, with no transfer");
  }

  function test_constructorRejectsAnInvalidInitialRow() public {
    IForwardingTable.InitialRow[] memory rows = new IForwardingTable.InitialRow[](2);
    rows[0] = IForwardingTable.InitialRow({
      token: dai, portal: daiPortal, factories: _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP)
    });
    rows[1] = IForwardingTable.InitialRow({
      token: usdc, portal: daiPortal, factories: _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP)
    });

    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotPortalUnderlying.selector, usdc, dai));
    _deploy(owner, funder, rows);
  }

  function test_constructorRejectsAnInitialRowWithAZeroSweepTip() public {
    IForwardingTable.InitialRow[] memory rows = new IForwardingTable.InitialRow[](1);
    rows[0] = IForwardingTable.InitialRow({
      token: dai, portal: daiPortal, factories: _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, 0)
    });

    vm.expectRevert(Errors.ForwardingTable__ZeroSweepTip.selector);
    _deploy(owner, funder, rows);
  }

  function test_constructorPinsRollupVersionOwnerAndBeneficiary() public view {
    assertEq(table.ROLLUP_VERSION(), ROLLUP_VERSION);
    assertEq(table.owner(), owner);
    assertEq(table.$beneficiary(), funder);
  }

  function test_constructorEmitsBeneficiaryUpdated() public {
    vm.expectEmit();
    emit IForwardingTable.BeneficiaryUpdated(address(0), funder);
    _deploy(owner, funder, _noRows());
  }

  function test_constructorRejectsZeroBeneficiary() public {
    vm.expectRevert(Errors.ForwardingTable__ZeroBeneficiary.selector);
    _deploy(owner, address(0), _noRows());
  }

  function test_constructorRejectsZeroOwner() public {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
    _deploy(address(0), funder, _noRows());
  }

  function test_addRowListsAToken() public {
    IForwardingTable.FactoryFees[] memory fees = _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP);
    vm.expectEmit();
    emit IForwardingTable.RowAdded(dai, address(daiPortal), fees);
    vm.prank(owner);
    table.addRow(dai, daiPortal, fees);

    (IOxidePortal portal, address beneficiary, uint128 beneficiaryFee, uint128 sweepTip) =
      table.rowFor(dai, DEPOSIT_FACTORY);
    assertEq(address(portal), address(daiPortal));
    assertEq(beneficiary, funder);
    assertEq(beneficiaryFee, BENEFICIARY_FEE);
    assertEq(sweepTip, SWEEP_TIP);
    assertEq(address(table.$rows(dai)), address(daiPortal));
  }

  function test_rowsAreIndependentPerToken() public {
    vm.startPrank(owner);
    table.addRow(dai, daiPortal, _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP));
    table.addRow(usdc, usdcPortal, _one(DEPOSIT_FACTORY, 0, 1));
    vm.stopPrank();

    (IOxidePortal portal,,, uint128 sweepTip) = table.rowFor(dai, DEPOSIT_FACTORY);
    assertEq(address(portal), address(daiPortal));
    assertEq(sweepTip, SWEEP_TIP);
    (portal,,, sweepTip) = table.rowFor(usdc, DEPOSIT_FACTORY);
    assertEq(address(portal), address(usdcPortal));
    assertEq(sweepTip, 1);
  }

  function test_factoriesAreIndependentInARow() public {
    IForwardingTable.FactoryFees[] memory fees = new IForwardingTable.FactoryFees[](3);
    fees[0] = IForwardingTable.FactoryFees({
      sipaFactory: DEPOSIT_FACTORY, beneficiaryFee: BENEFICIARY_FEE, sweepTip: SWEEP_TIP
    });
    fees[1] =
      IForwardingTable.FactoryFees({sipaFactory: REGISTRATION_FACTORY, beneficiaryFee: 0, sweepTip: 2 * SWEEP_TIP});
    fees[2] = IForwardingTable.FactoryFees({
      sipaFactory: ADD_PASSKEY_FACTORY, beneficiaryFee: 3 * BENEFICIARY_FEE, sweepTip: 3 * SWEEP_TIP
    });
    vm.prank(owner);
    table.addRow(dai, daiPortal, fees);

    for (uint256 i = 0; i < fees.length; i++) {
      (IOxidePortal portal,, uint128 beneficiaryFee, uint128 sweepTip) = table.rowFor(dai, fees[i].sipaFactory);
      assertEq(address(portal), address(daiPortal));
      assertEq(beneficiaryFee, fees[i].beneficiaryFee);
      assertEq(sweepTip, fees[i].sweepTip);
    }
  }

  function test_addRowRejectsAListedToken() public {
    IOxidePortal newPortal = _portal(dai, ROLLUP_VERSION);
    vm.startPrank(owner);
    table.addRow(dai, daiPortal, _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP));

    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenAlreadyListed.selector, dai));
    table.addRow(dai, newPortal, _one(REGISTRATION_FACTORY, 0, SWEEP_TIP));
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenAlreadyListed.selector, dai));
    table.addRow(dai, daiPortal, _one(REGISTRATION_FACTORY, 0, SWEEP_TIP));
    vm.stopPrank();

    assertEq(address(table.$rows(dai)), address(daiPortal));
  }

  function test_addRowRejectsADuplicateFactory() public {
    IForwardingTable.FactoryFees[] memory fees = new IForwardingTable.FactoryFees[](3);
    fees[0] = IForwardingTable.FactoryFees({
      sipaFactory: DEPOSIT_FACTORY, beneficiaryFee: BENEFICIARY_FEE, sweepTip: SWEEP_TIP
    });
    fees[1] = IForwardingTable.FactoryFees({
      sipaFactory: REGISTRATION_FACTORY, beneficiaryFee: BENEFICIARY_FEE, sweepTip: SWEEP_TIP
    });
    fees[2] = IForwardingTable.FactoryFees({
      sipaFactory: DEPOSIT_FACTORY, beneficiaryFee: 2 * BENEFICIARY_FEE, sweepTip: 2 * SWEEP_TIP
    });
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__FactoryAlreadyListed.selector, dai, DEPOSIT_FACTORY));
    vm.prank(owner);
    table.addRow(dai, daiPortal, fees);
  }

  function test_addRowRejectsAnEmptyFactoryList() public {
    IForwardingTable.FactoryFees[] memory fees = new IForwardingTable.FactoryFees[](0);
    vm.expectRevert(Errors.ForwardingTable__NoFactories.selector);
    vm.prank(owner);
    table.addRow(dai, daiPortal, fees);
  }

  function test_constructorRejectsAnInitialRowWithNoFactories() public {
    IForwardingTable.InitialRow[] memory rows = new IForwardingTable.InitialRow[](1);
    rows[0] =
      IForwardingTable.InitialRow({token: dai, portal: daiPortal, factories: new IForwardingTable.FactoryFees[](0)});

    vm.expectRevert(Errors.ForwardingTable__NoFactories.selector);
    _deploy(owner, funder, rows);
  }

  function testFuzz_addRowStoresAnyAmounts(address _sipaFactory, uint128 _beneficiaryFee, uint128 _sweepTip) public {
    address sipaFactory = address(uint160(bound(uint160(_sipaFactory), 1, type(uint160).max)));
    _sweepTip = uint128(bound(_sweepTip, 1, type(uint128).max));
    vm.prank(owner);
    table.addRow(dai, daiPortal, _one(sipaFactory, _beneficiaryFee, _sweepTip));

    (,, uint128 beneficiaryFee, uint128 sweepTip) = table.rowFor(dai, sipaFactory);
    assertEq(beneficiaryFee, _beneficiaryFee);
    assertEq(sweepTip, _sweepTip);
  }

  function testFuzz_addRowRejectsNonOwner(address _caller) public {
    vm.assume(_caller != owner);
    IForwardingTable.FactoryFees[] memory fees = _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP);
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, _caller));
    vm.prank(_caller);
    table.addRow(dai, daiPortal, fees);
  }

  function test_addRowRejectsZeroPortal() public {
    IForwardingTable.FactoryFees[] memory fees = _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP);
    vm.expectRevert(Errors.ForwardingTable__ZeroPortal.selector);
    vm.prank(owner);
    table.addRow(dai, IOxidePortal(address(0)), fees);
  }

  function test_addRowRejectsZeroSweepTip() public {
    IForwardingTable.FactoryFees[] memory fees = new IForwardingTable.FactoryFees[](2);
    fees[0] = IForwardingTable.FactoryFees({
      sipaFactory: DEPOSIT_FACTORY, beneficiaryFee: BENEFICIARY_FEE, sweepTip: SWEEP_TIP
    });
    fees[1] =
      IForwardingTable.FactoryFees({sipaFactory: REGISTRATION_FACTORY, beneficiaryFee: BENEFICIARY_FEE, sweepTip: 0});
    vm.expectRevert(Errors.ForwardingTable__ZeroSweepTip.selector);
    vm.prank(owner);
    table.addRow(dai, daiPortal, fees);
  }

  function test_addRowRejectsTheZeroFactory() public {
    IForwardingTable.FactoryFees[] memory fees = new IForwardingTable.FactoryFees[](2);
    fees[0] = IForwardingTable.FactoryFees({
      sipaFactory: DEPOSIT_FACTORY, beneficiaryFee: BENEFICIARY_FEE, sweepTip: SWEEP_TIP
    });
    fees[1] =
      IForwardingTable.FactoryFees({sipaFactory: address(0), beneficiaryFee: BENEFICIARY_FEE, sweepTip: SWEEP_TIP});
    vm.expectRevert(Errors.ForwardingTable__ZeroFactory.selector);
    vm.prank(owner);
    table.addRow(dai, daiPortal, fees);
  }

  function test_addRowRejectsAPortalForAnotherToken() public {
    IForwardingTable.FactoryFees[] memory fees = _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP);
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotPortalUnderlying.selector, dai, usdc));
    vm.prank(owner);
    table.addRow(dai, usdcPortal, fees);
  }

  function test_addRowRejectsAPortalOnAnotherRollupVersion() public {
    IOxidePortal stale = _portal(dai, ROLLUP_VERSION - 1);
    IForwardingTable.FactoryFees[] memory fees = _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.ForwardingTable__RollupVersionMismatch.selector, ROLLUP_VERSION - 1, ROLLUP_VERSION)
    );
    vm.prank(owner);
    table.addRow(dai, stale, fees);
  }

  function testFuzz_addFactoriesRejectsAChangeToAListedFactory(uint128 _beneficiaryFee, uint128 _sweepTip) public {
    _sweepTip = uint128(bound(_sweepTip, 1, type(uint128).max));
    vm.startPrank(owner);
    table.addRow(dai, daiPortal, _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP));

    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__FactoryAlreadyListed.selector, dai, DEPOSIT_FACTORY));
    table.addFactories(dai, _one(DEPOSIT_FACTORY, _beneficiaryFee, _sweepTip));
    vm.stopPrank();

    (,, uint128 beneficiaryFee, uint128 sweepTip) = table.rowFor(dai, DEPOSIT_FACTORY);
    assertEq(beneficiaryFee, BENEFICIARY_FEE);
    assertEq(sweepTip, SWEEP_TIP);
  }

  function test_addFactoriesAddsAFactoryToAListedToken() public {
    vm.startPrank(owner);
    table.addRow(dai, daiPortal, _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP));

    IForwardingTable.FactoryFees[] memory fees = _one(REGISTRATION_FACTORY, 0, 2 * SWEEP_TIP);
    vm.expectEmit();
    emit IForwardingTable.FactoriesAdded(dai, fees);
    table.addFactories(dai, fees);
    vm.stopPrank();

    (IOxidePortal portal,, uint128 beneficiaryFee, uint128 sweepTip) = table.rowFor(dai, DEPOSIT_FACTORY);
    assertEq(address(portal), address(daiPortal));
    assertEq(beneficiaryFee, BENEFICIARY_FEE);
    assertEq(sweepTip, SWEEP_TIP);
    (,, beneficiaryFee, sweepTip) = table.rowFor(dai, REGISTRATION_FACTORY);
    assertEq(beneficiaryFee, 0);
    assertEq(sweepTip, 2 * SWEEP_TIP);
  }

  function test_addFactoriesRejectsAnUnlistedToken() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, dai));
    vm.prank(owner);
    table.addFactories(dai, _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP));
  }

  function testFuzz_addFactoriesRejectsNonOwner(address _caller) public {
    vm.assume(_caller != owner);
    vm.prank(owner);
    table.addRow(dai, daiPortal, _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP));

    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, _caller));
    vm.prank(_caller);
    table.addFactories(dai, _one(REGISTRATION_FACTORY, 0, SWEEP_TIP));
  }

  function test_rowForRejectsAnUnlistedToken() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.ForwardingTable__TokenNotListed.selector, dai));
    table.rowFor(dai, DEPOSIT_FACTORY);
  }

  function test_rowForRejectsAFactoryThatIsNotListed() public {
    vm.prank(owner);
    table.addRow(dai, daiPortal, _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP));

    vm.expectRevert(
      abi.encodeWithSelector(Errors.ForwardingTable__FactoryNotListed.selector, dai, REGISTRATION_FACTORY)
    );
    table.rowFor(dai, REGISTRATION_FACTORY);
  }

  function test_setBeneficiaryAppliesToEveryRow() public {
    address pool = makeAddr("pool");
    vm.startPrank(owner);
    table.addRow(dai, daiPortal, _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP));
    table.addRow(usdc, usdcPortal, _one(REGISTRATION_FACTORY, BENEFICIARY_FEE, SWEEP_TIP));

    vm.expectEmit();
    emit IForwardingTable.BeneficiaryUpdated(funder, pool);
    table.setBeneficiary(pool);
    vm.stopPrank();

    assertEq(table.$beneficiary(), pool);
    (, address beneficiary,,) = table.rowFor(dai, DEPOSIT_FACTORY);
    assertEq(beneficiary, pool);
    (, beneficiary,,) = table.rowFor(usdc, REGISTRATION_FACTORY);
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
    IForwardingTable.FactoryFees[] memory fees = _one(DEPOSIT_FACTORY, BENEFICIARY_FEE, SWEEP_TIP);
    vm.prank(owner);
    table.transferOwnership(multisig);

    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner));
    vm.prank(owner);
    table.addRow(dai, daiPortal, fees);

    vm.prank(multisig);
    table.addRow(dai, daiPortal, fees);
    (IOxidePortal portal,,,) = table.rowFor(dai, DEPOSIT_FACTORY);
    assertEq(address(portal), address(daiPortal));
  }

  function _deploy(address _owner, address _beneficiary, IForwardingTable.InitialRow[] memory _rows)
    internal
    returns (ForwardingTable)
  {
    return new ForwardingTable(
      IForwardingTable.ConstructorArgs({
        owner: _owner, rollupVersion: ROLLUP_VERSION, beneficiary: _beneficiary, rows: _rows
      })
    );
  }

  function _noRows() internal pure returns (IForwardingTable.InitialRow[] memory) {
    return new IForwardingTable.InitialRow[](0);
  }

  function _one(address _sipaFactory, uint128 _beneficiaryFee, uint128 _sweepTip)
    internal
    pure
    returns (IForwardingTable.FactoryFees[] memory fees)
  {
    fees = new IForwardingTable.FactoryFees[](1);
    fees[0] =
      IForwardingTable.FactoryFees({sipaFactory: _sipaFactory, beneficiaryFee: _beneficiaryFee, sweepTip: _sweepTip});
  }

  function _portal(address _token, uint256 _version) internal returns (IOxidePortal) {
    return IOxidePortal(address(new MockPortal(IERC20(_token), _version)));
  }
}
