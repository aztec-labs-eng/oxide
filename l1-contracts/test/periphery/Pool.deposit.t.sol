// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {IDepositSubsidyManager} from "@periphery/interfaces/IDepositSubsidyManager.sol";
import {IDepositFeeStore} from "@periphery/interfaces/IDepositFeeStore.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {Errors} from "@periphery/Errors.sol";

/// @dev Deposit subsidy manager that grants a fixed top-up and actually pays it out, so the subsidy path can
///      be exercised without configuring the production manager.
contract FundedSubsidyManager is IDepositSubsidyManager {
  uint256 internal immutable SUBSIDY;

  constructor(uint256 _subsidy) {
    SUBSIDY = _subsidy;
  }

  function depositSubsidy(address, IERC20, uint256, uint256) external view returns (uint256) {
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

/// @dev An arbitrary contract sweeping through the pool: not a SIPA, just approve + deposit in one call.
contract NonSIPADepositor {
  function deposit(
    IDepositPool _pool,
    IERC20 _token,
    address _relayer,
    uint256 _amount,
    bytes32 _recipientCommitment,
    address _subsidyManager,
    address _feeStore
  ) external {
    _token.approve(address(_pool), _amount);
    _pool.relayedDeposit(address(_token), _relayer, _amount, _recipientCommitment, _subsidyManager, _feeStore);
  }
}

/// @notice Pool's deposit entrypoint: permissionless, deducts the flat fee, forwards the remainder into the
///         registered Portal, and pays the relayer the sender-funded fee plus a subsidy-manager-decided top-up —
///         the Pool keeps nothing. The subsidy is a measured, capped gas refund, so no caller identity is needed:
///         whoever calls, the refund stays at or below what the call verifiably burned. Exercises the real
///         `OxidePortal.deposit` rail end to end.
contract PoolDepositTest is OxidePortalBase {
  address internal relayer = makeAddr("relayer");
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;
  /// @dev Mirrors `DepositSubsidyManager.MEASURED_GAS_OVERHEAD`; the credited refund is four fifths of the
  ///      measured gas plus this.
  uint256 internal constant MEASURED_GAS_OVERHEAD = 25_000;
  /// @dev At 0.4 gwei basefee with the 8-dec 2500e8 feed and an 18-dec token, one credited gas unit prices at
  ///      exactly 1e12 token units, so gas quantities convert to token amounts by this factor.
  uint256 internal constant TOKEN_PER_GAS = 1e12;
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
    DepositSIPA sipa = _sipa(address(new ZeroFeeStore()));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.expectEmit(true, true, true, true, address(sipa));
    emit SIPABase.Sweep(0, DEPOSIT_AMOUNT);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT);
    // No fee and the unconfigured manager grants no subsidy: relayer unpaid, Pool keeps nothing.
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(relayer), 0);
    assertEq(underlying.balanceOf(address(sipa)), 0);
  }

  function test_feePaidEntirelyToRelayerPoolKeepsNothing() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    // The whole fee ships to the relayer; the Pool skims nothing.
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(pool)), 0);
  }

  function test_subsidyManagerTopsUpRelayer() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    FundedSubsidyManager funded = new FundedSubsidyManager(3 ether);
    underlying.mint(address(funded), 3 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(funded), _depositIntent(), "");

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee + 3 ether);
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(address(funded)), 0);
  }

  // ─── measured, capped subsidy: no caller is refunded more than it burned ───

  function test_realSubsidyManagerRefundsMeasuredGas() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    DepositSubsidyManager sm = _realManager();
    underlying.mint(address(sm), DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    sipa.sweep(address(underlying), relayer, address(sm), _depositIntent(), "");
    uint256 burned = _lastCallBurn();

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    // fee == approximateMinProfit cancels, so the subsidy is exactly the credited gas cost: nonzero beyond the
    // constant allowance (the measured leg fired) and below the sweep's own burn.
    uint256 subsidy = underlying.balanceOf(relayer) - fee;
    assertGt(subsidy, MEASURED_GAS_OVERHEAD * TOKEN_PER_GAS, "measured gas leg missing");
    assertLe(subsidy, burned * TOKEN_PER_GAS, "refund exceeds the caller's burn");
  }

  function test_subsidyCappedPerDeposit() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);
    // 1000x the unit basefee: the measured cost dwarfs the cap, so the cap is what pays out.
    vm.fee(4e11);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, address(portal), aggregator);
    uint128 cap = 5e16;
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), cap, uint128(fee));
    underlying.mint(address(sm), DEPOSIT_AMOUNT);

    sipa.sweep(address(underlying), relayer, address(sm), _depositIntent(), "");

    assertEq(underlying.balanceOf(relayer), fee + cap);
  }

  function test_directCallerGetsRefundBelowItsBurn() external {
    DepositSubsidyManager sm = _realManager();
    underlying.mint(address(sm), DEPOSIT_AMOUNT);
    underlying.mint(address(this), DEPOSIT_AMOUNT);
    underlying.approve(address(pool), type(uint256).max);

    pool.relayedDeposit(address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(sm), address(feeStore));
    uint256 burned = _lastCallBurn();

    // The deposit landed and the direct caller's relayer was refunded strictly less than the call burned: the
    // measurement window plus the constant allowance undershoots the full frame, so sweeping cannot profit.
    uint256 subsidy = underlying.balanceOf(relayer) - fee;
    assertGt(subsidy, 0);
    assertLe(subsidy, burned * TOKEN_PER_GAS, "refund exceeds the caller's burn");
  }

  function test_contractCallerNeverRefundedMoreThanItSpends() external {
    NonSIPADepositor depositor = new NonSIPADepositor();
    DepositSubsidyManager sm = _realManager();
    underlying.mint(address(sm), DEPOSIT_AMOUNT);
    underlying.mint(address(depositor), DEPOSIT_AMOUNT);

    depositor.deposit(
      IDepositPool(address(pool)),
      IERC20(address(underlying)),
      relayer,
      DEPOSIT_AMOUNT,
      RECIPIENT_HASH,
      address(sm),
      address(feeStore)
    );
    uint256 burned = _lastCallBurn();

    uint256 subsidy = underlying.balanceOf(relayer) - fee;
    assertGt(subsidy, 0);
    assertLe(subsidy, burned * TOKEN_PER_GAS, "refund exceeds the caller's burn");
  }

  function test_EOACallerCanDeposit() external {
    address eoa = makeAddr("eoa");
    underlying.mint(eoa, DEPOSIT_AMOUNT);
    uint256 portalBefore = underlying.balanceOf(address(portal));
    vm.startPrank(eoa);
    underlying.approve(address(pool), type(uint256).max);

    pool.relayedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(depositSubsidyManager), address(feeStore)
    );
    vm.stopPrank();

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    // The unconfigured fixture manager grants no subsidy; the sender-funded fee still pays the relayer.
    assertEq(underlying.balanceOf(relayer), fee);
  }

  function test_revertsWithoutSubsidyManager() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.Pool__MissingSubsidyManager.selector);
    sipa.sweep(address(underlying), relayer, address(0), _depositIntent(), "");
  }

  function test_revertsWhenAmountBelowFee() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), fee - 1);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, fee - 1, fee));
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");
  }

  function test_revertsWhenAmountEqualsFee() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    underlying.mint(address(sipa), fee);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, fee, fee));
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");
  }

  function test_revertsWithoutDepositFeeStore() external {
    DepositSIPA sipa = _sipa(address(0));
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(Errors.Pool__MissingDepositFeeStore.selector);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");
  }

  function test_relayedDepositRevertsForUnregisteredToken() external {
    DepositSIPA sipa = _sipa(address(feeStore));
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(address(sipa), DEPOSIT_AMOUNT);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(other)));
    sipa.sweep(address(other), relayer, address(depositSubsidyManager), _depositIntent(), "");
  }

  function test_rollupVersionMatchesPinnedRollup() external view {
    assertEq(pool.rollupVersion(), ROLLUP_VERSION);
  }

  /// @dev A deposit intent commits to its recipient: intentData is the recipient commitment, intentHash its keccak.
  function _depositIntent() internal pure returns (bytes memory) {
    return abi.encode(RECIPIENT_HASH);
  }

  /// @dev Production manager at the unit-price setup (see `TOKEN_PER_GAS`), configured with
  ///      fee == approximateMinProfit == minFee so the quote is exactly the credited gas cost.
  function _realManager() internal returns (DepositSubsidyManager) {
    vm.fee(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    DepositSubsidyManager sm = new DepositSubsidyManager(OWNER, address(portal), aggregator);
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), type(uint128).max, uint128(fee));
    return sm;
  }

  /// @dev Net gas the test's last external call burned (frame gas minus realized refunds); the caller's real spend
  ///      also includes intrinsic and calldata gas on top, so this is a strict bound for refund checks.
  function _lastCallBurn() internal view returns (uint256) {
    Vm.Gas memory g = vm.lastCallGas();
    return uint256(int256(uint256(g.gasTotalUsed)) - int256(g.gasRefunded));
  }

  /// @dev A factory-deployed deposit SIPA bound to `_feeStore`. Distinct fee stores yield distinct clone addresses,
  ///      so each test gets its own.
  function _sipa(address _feeStore) internal returns (DepositSIPA) {
    return DepositSIPA(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(),
        keccak256(_depositIntent()),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        address(pool),
        _feeStore,
        true
      )
    );
  }
}
