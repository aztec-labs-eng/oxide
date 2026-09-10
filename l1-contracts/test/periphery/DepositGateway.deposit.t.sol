// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {USDC} from "@periphery/ThreePoolLib.sol";
import {RegistrationSIPA} from "@periphery/RegistrationSIPA.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

contract DepositGatewayDepositTest is OxidePortalBase {
  address internal relayer = makeAddr("relayer");
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;
  uint256 internal fee;

  function setUp() public override {
    super.setUp();
    _initialize();
    fee = DEPOSIT_FEE;
  }

  function test_depositFeeIsFlatQuarterOfDai() external pure {
    assertEq(DEPOSIT_FEE, 25e16);
  }

  function test_aZeroFeeForwardsTheFullBalanceAndPaysNoFee() external {
    underlying.mint(address(this), DEPOSIT_AMOUNT);
    underlying.approve(address(gateway), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    gateway.relayedDeposit(address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, 0);

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT);
    assertEq(underlying.balanceOf(address(gateway)), 0);
    assertEq(underlying.balanceOf(relayer), 0);
  }

  function test_feePaidEntirelyToRelayerGatewayKeepsNothing() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(gateway)), 0);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
  }

  function test_donationDoesNotIncreaseDepositCredit() external {
    DepositSIPA sipa = _sipa();
    uint256 donation = 7 ether;
    underlying.mint(address(gateway), donation);
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(address(gateway)), donation);
  }

  function test_depositPaysOnlyTheFeeWhateverManagerIsNamed() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    address named = makeAddr("wellFundedManager");
    underlying.mint(named, 3 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(gateway)), 0);
    assertEq(underlying.balanceOf(named), 3 ether, "the named manager is untouched");
  }

  function test_bareSweepPaysTheFeeAndDrawsNoSubsidy() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    vm.fee(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, address(gateway), aggregator, sipaFactory);
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), type(uint128).max, uint128(fee));
    underlying.mint(address(sm), 100 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee, "a bare sweep pays the fee and nothing more");
    assertEq(underlying.balanceOf(address(sm)), 100 ether, "the budget is untouched");
    assertEq(underlying.balanceOf(address(gateway)), 0);
  }

  function test_sweepWithoutASubsidyManagerStillBridges() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee);
  }

  function test_revertsWhenAmountBelowFee() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), fee - 1);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositGateway__DepositBelowFee.selector, fee - 1, fee));
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
  }

  function test_revertsWhenAmountEqualsFee() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), fee);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositGateway__DepositBelowFee.selector, fee, fee));
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
  }

  function test_anImplementationRefusesAZeroFee() external {
    vm.expectRevert(Errors.SIPA__ZeroDepositFee.selector);
    new DepositSIPA(IDepositPool(address(gateway)), 0);

    vm.expectRevert(Errors.SIPA__ZeroDepositFee.selector);
    new RegistrationSIPA(IDepositPool(address(gateway)), 0);
  }

  function test_relayedDepositRevertsForUnregisteredToken() external {
    DepositSIPA sipa = _sipa();
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.DepositGateway__NoPortalForToken.selector, address(other)));
    sipa.sweep(address(other), relayer, _depositIntent(), "");
  }

  function test_relayedDepositRevertsForUsdcOnMainnet() external {
    vm.chainId(1);
    address caller = makeAddr("caller");
    vm.expectRevert(abi.encodeWithSelector(Errors.DepositGateway__NoPortalForToken.selector, address(USDC)));
    vm.prank(caller);
    gateway.relayedDeposit(address(USDC), caller, DEPOSIT_AMOUNT, keccak256("recipient"), DEPOSIT_FEE);
  }

  function test_rollupVersionMatchesPinnedRollup() external view {
    assertEq(gateway.rollupVersion(), ROLLUP_VERSION);
  }

  function _depositIntent() internal pure returns (bytes memory) {
    return abi.encode(RECIPIENT_HASH);
  }

  function _sipa() internal returns (DepositSIPA) {
    return _sipa("recovery");
  }

  function _sipa(string memory _recoveryLabel) internal returns (DepositSIPA) {
    return _sipaOf(address(depositSIPAImplementation), _recoveryLabel);
  }

  function _sipaOf(address _implementation, string memory _recoveryLabel) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        _implementation, keccak256(_depositIntent()), makeAddr(_recoveryLabel), ROLLUP_VERSION, true
      )
    );
  }
}
