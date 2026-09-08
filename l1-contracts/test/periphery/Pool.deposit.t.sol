// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {Pool} from "@periphery/Pool.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {RegistrationSIPA} from "@periphery/RegistrationSIPA.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Pool's deposit entrypoint: deducts the fee its caller names, forwards the remainder into the registered
///         Portal, and pays the relayer that fee — the Pool keeps nothing. Exercises the real
///         `OxidePortal.deposit` rail end to end. What an arbitrary caller can and cannot do here is
///         `Pool.ungatedDeposit.t.sol`.
contract PoolDepositTest is OxidePortalBase {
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
    // Nothing pins the fee at the Pool: a caller naming zero simply bridges the lot and pays its relayer nothing.
    underlying.mint(address(this), DEPOSIT_AMOUNT);
    underlying.approve(address(pool), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    pool.relayedDeposit(address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, 0);

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT);
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(relayer), 0);
  }

  /// @dev Both intents route through one path, and a deposit commits no fee: the routing's fee-recipient leg never
  ///      fires, and the relayer's cut comes out of the whole balance.
  function test_feePaidEntirelyToRelayerPoolKeepsNothing() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    // The whole fee ships to the relayer; the Pool skims nothing and no third party is paid.
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(FEE_BENEFICIARY), 0);
  }

  function test_depositPaysOnlyTheFeeWhateverManagerIsNamed() external {
    // The Pool never reaches for the named manager's reserve. A sweep earns a subsidy by going through
    // `DepositSubsidyManager.sweepForSubsidy`, which is the only thing that measures what the sweep cost.
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    address named = makeAddr("wellFundedManager");
    underlying.mint(named, 3 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(named), 3 ether, "the named manager is untouched");
  }

  function test_bareSweepPaysTheFeeAndDrawsNoSubsidy() external {
    // The deposit path pays the fee and stops. Nothing inside it could price a sweep anyway: the intent's work
    // has already run by the time the Pool is reached.
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    vm.fee(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, address(portal), aggregator, sipaFactory);
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), type(uint128).max, uint128(fee));
    underlying.mint(address(sm), 100 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee, "a bare sweep pays the fee and nothing more");
    assertEq(underlying.balanceOf(address(sm)), 100 ether, "the budget is untouched");
    assertEq(underlying.balanceOf(address(pool)), 0);
  }

  function test_sweepWithoutASubsidyManagerStillBridges() external {
    // The Pool has no use for the argument, so naming nothing costs the sweep only its subsidy.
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

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, fee - 1, fee));
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
  }

  function test_revertsWhenAmountEqualsFee() external {
    DepositSIPA sipa = _sipa();
    underlying.mint(address(sipa), fee);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, fee, fee));
    sipa.sweep(address(underlying), relayer, _depositIntent(), "");
  }

  /// @dev An implementation refuses a zero fee at construction, so no blessed clone can sweep for free. The Pool
  ///      takes whatever its caller names, which is `Pool.ungatedDeposit.t.sol`'s business.
  function test_anImplementationRefusesAZeroFee() external {
    vm.expectRevert(Errors.SIPA__ZeroDepositFee.selector);
    new DepositSIPA(IDepositPool(address(pool)), 0);

    vm.expectRevert(Errors.SIPA__ZeroDepositFee.selector);
    new RegistrationSIPA(IDepositPool(address(pool)), 0);
  }

  function test_relayedDepositRevertsForUnregisteredToken() external {
    DepositSIPA sipa = _sipa();
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(other)));
    sipa.sweep(address(other), relayer, _depositIntent(), "");
  }

  function test_rollupVersionMatchesPinnedRollup() external view {
    assertEq(pool.rollupVersion(), ROLLUP_VERSION);
  }

  /// @dev A deposit intent commits to its recipient: intentData is the recipient commitment, intentHash its keccak.
  function _depositIntent() internal pure returns (bytes memory) {
    return abi.encode(RECIPIENT_HASH);
  }

  /// @dev A factory-deployed deposit SIPA. The recovery address is the only arg a test varies, so it is what keeps
  ///      clone addresses distinct across calls.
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
