// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {SIPA} from "@periphery/SIPA.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {IDepositSubsidyManager} from "@periphery/interfaces/IDepositSubsidyManager.sol";
import {IDepositFeeStore} from "@periphery/interfaces/IDepositFeeStore.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@periphery/Errors.sol";

/// @dev Deposit subsidy manager that grants a fixed top-up and actually pays it out, so the subsidy path can
///      be exercised without configuring the production manager.
contract FundedSubsidyManager is IDepositSubsidyManager {
  uint256 internal immutable SUBSIDY;

  constructor(uint256 _subsidy) {
    SUBSIDY = _subsidy;
  }

  function depositSubsidy(address, IERC20, uint256) external view returns (uint256) {
    return SUBSIDY;
  }

  function release(IERC20 _token, uint256 _amount, address _to) external {
    _token.transfer(_to, _amount);
  }
}

/// @dev The canonical store's fee is a nonzero constant; the Pool's zero-fee branch stays reachable through
///      third-party stores like this one.
contract ZeroFeeStore is IDepositFeeStore {
  function depositFee(IERC20) external pure returns (uint256) {
    return 0;
  }
}

/// @notice Pool's deposit entrypoint: permissionless, deducts the flat fee, forwards the remainder into the
///         registered Portal, and pays the relayer the sender-funded fee plus a subsidy-manager-decided top-up —
///         the Pool keeps nothing. Exercises the real `OxidePortal.deposit` rail end to end.
contract PoolDepositTest is OxidePortalBase {
  address internal relayer = makeAddr("relayer");
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;
  DepositFeeStore internal feeStore;
  uint256 internal fee;

  function setUp() public override {
    super.setUp();
    _initialize();
    feeStore = new DepositFeeStore();
    fee = feeStore.depositFee(IERC20(address(underlying)));
  }

  function test_depositFeeIsFlatQuarterOfDai() external view {
    assertEq(feeStore.depositFee(IERC20(address(underlying))), 25e16);
  }

  function test_zeroFeeStoreForwardsFullBalanceAndPaysNoFee() external {
    SIPA sipa = _sipa(address(new ZeroFeeStore()));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.expectEmit(true, true, true, true, address(sipa));
    emit SIPA.Sweep(0, DEPOSIT_AMOUNT);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager));

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT);
    // No fee and the unconfigured manager grants no subsidy: relayer unpaid, Pool keeps nothing.
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(relayer), 0);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  function test_feePaidEntirelyToRelayerPoolKeepsNothing() external {
    SIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager));

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    // The whole fee ships to the relayer; the Pool skims nothing.
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(pool)), 0);
  }

  function test_subsidyManagerTopsUpRelayer() external {
    SIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    FundedSubsidyManager funded = new FundedSubsidyManager(3 ether);
    underlying.mint(address(funded), 3 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(funded));

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee + 3 ether);
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(address(funded)), 0);
  }

  function test_realSubsidyManagerPaysGasPricedSubsidy() external {
    SIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    // 0.4 gwei basefee with the 8-dec 2500e8 feed and 18-dec token makes the gas leg exactly
    // CHEAPEST_SIPA_SWEEP_GAS * 1e12; +approximateMinProfit − fee cancels at equal values.
    vm.fee(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, address(portal), aggregator);
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), type(uint128).max, uint128(fee));
    uint256 subsidy = uint256(OxideConstants.CHEAPEST_SIPA_SWEEP_GAS) * 1e12;
    underlying.mint(address(sm), subsidy);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(sm));

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee + subsidy);
    assertEq(underlying.balanceOf(address(sm)), 0);
    assertEq(underlying.balanceOf(address(pool)), 0);
  }

  function test_revertsWithoutSubsidyManager() external {
    SIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.Pool__MissingSubsidyManager.selector);
    sipa.sweep(address(underlying), relayer, address(0));
  }

  function test_revertsWhenAmountBelowFee() external {
    SIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), fee - 1);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, fee - 1, fee));
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager));
  }

  function test_revertsWhenAmountEqualsFee() external {
    SIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), fee);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, fee, fee));
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager));
  }

  function test_revertsWithoutDepositFeeStore() external {
    SIPA sipa = _sipa(address(0));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.Pool__MissingDepositFeeStore.selector);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager));
  }

  function test_relayedDepositRevertsForUnregisteredToken() external {
    SIPA sipa = _sipa(address(feeStore));
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(other)));
    sipa.sweep(address(other), relayer, address(depositSubsidyManager));
  }

  // ─── the deposit entrypoint is permissionless ───

  /// @dev `relayedDeposit` accepts any caller, which is what lets contracts like the registration flow reuse it
  ///      without a SIPA hop.
  function test_directCallerCanDeposit() external {
    underlying.mint(address(this), DEPOSIT_AMOUNT);
    underlying.approve(address(pool), type(uint256).max);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    pool.relayedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(depositSubsidyManager), address(feeStore)
    );

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(pool)), 0);
  }

  function test_rollupVersionMatchesPinnedRollup() external view {
    assertEq(pool.rollupVersion(), ROLLUP_VERSION);
  }

  /// @dev A registry-deployed SIPA bound to `_feeStore`. Distinct fee stores yield distinct clone addresses, so
  ///      each test gets its own.
  function _sipa(address _feeStore) internal returns (SIPA) {
    return SIPA(
      accountRegistry.deploySIPAContract(
        RECIPIENT_HASH, makeAddr("recovery"), ROLLUP_VERSION, address(pool), _feeStore, true
      )
    );
  }
}
