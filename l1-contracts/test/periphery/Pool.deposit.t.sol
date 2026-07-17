// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {Pool} from "@periphery/Pool.sol";
import {SubsidyManager} from "@periphery/SubsidyManager.sol";
import {ISubsidyManager} from "@periphery/interfaces/ISubsidyManager.sol";
import {IDepositFeeStore} from "@periphery/interfaces/IDepositFeeStore.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@periphery/Errors.sol";

/// @dev SubsidyManager that grants a fixed top-up and actually pays it out, so the subsidy path can
///      be exercised without configuring the production manager.
contract FundedSubsidyManager is ISubsidyManager {
  uint256 internal immutable SUBSIDY;

  constructor(uint256 _subsidy) {
    SUBSIDY = _subsidy;
  }

  function withdrawalSubsidy(address, ITippedPortal.RewardContext calldata, uint256) external pure returns (uint256) {
    return 0;
  }

  function proverSubsidy(address, ITippedPortal.RewardContext calldata, uint256) external pure returns (uint256) {
    return 0;
  }

  function batchWithdrawalSubsidy(address, ITippedPortal.RewardContext[] memory, bool, address)
    external
    pure
    returns (uint256)
  {
    return 0;
  }

  function batchProverSubsidy(address, ITippedPortal.RewardContext[] memory, address) external pure returns (uint256) {
    return 0;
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

/// @notice Pool's deposit entrypoint: deducts the flat fee, forwards the remainder into the
///         registered Portal, and pays the relayer the sender-funded fee plus a SubsidyManager-decided
///         top-up — the Pool keeps nothing. Exercises the real `OxidePortal.deposit` rail end to end.
contract PoolDepositTest is OxidePortalBase {
  address internal depositor = makeAddr("depositor");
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
    underlying.mint(depositor, DEPOSIT_AMOUNT);
    vm.prank(depositor);
    underlying.approve(address(pool), type(uint256).max);
  }

  function test_depositFeeIsFlatQuarterOfBold() external {
    assertEq(feeStore.depositFee(IERC20(address(underlying))), 25e16);
  }

  function test_zeroFeeStoreForwardsFullBalanceAndPaysNoFee() external {
    ZeroFeeStore zeroFeeStore = new ZeroFeeStore();
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.prank(depositor);
    (,, uint256 forwardedAmount) = pool.relayedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(subsidyManager), address(zeroFeeStore)
    );

    assertEq(forwardedAmount, DEPOSIT_AMOUNT);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT);
    // No fee and the unconfigured manager grants no subsidy: relayer unpaid, Pool keeps nothing.
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(relayer), 0);
    assertEq(underlying.balanceOf(depositor), 0);
  }

  function test_feePaidEntirelyToRelayerPoolKeepsNothing() external {
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.prank(depositor);
    (,, uint256 forwardedAmount) = pool.relayedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(subsidyManager), address(feeStore)
    );

    assertEq(forwardedAmount, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    // The whole fee ships to the relayer; the Pool skims nothing.
    assertEq(underlying.balanceOf(relayer), fee);
    assertEq(underlying.balanceOf(address(pool)), 0);
  }

  function test_subsidyManagerTopsUpRelayer() external {
    FundedSubsidyManager funded = new FundedSubsidyManager(3 ether);
    underlying.mint(address(funded), 3 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.prank(depositor);
    pool.relayedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(funded), address(feeStore)
    );

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee + 3 ether);
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(address(funded)), 0);
  }

  function test_realSubsidyManagerPaysGasPricedSubsidy() external {
    // 0.4 gwei basefee with the 8-dec 2500e8 feed and 18-dec token makes the gas leg exactly
    // CHEAPEST_SIPA_SWEEP_GAS * 1e12; +approximateMinProfit − fee cancels at equal values.
    vm.fee(4e8);
    MockV3Aggregator aggregator = new MockV3Aggregator(8, 2500e8);
    SubsidyManager sm = new SubsidyManager(OWNER, address(portal), aggregator);
    vm.prank(OWNER);
    sm.setDepositConfig(uint128(fee), type(uint128).max);
    uint256 subsidy = uint256(OxideConstants.CHEAPEST_SIPA_SWEEP_GAS) * 1e12;
    underlying.mint(address(sm), subsidy);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.prank(depositor);
    pool.relayedDeposit(address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(sm), address(feeStore));

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - fee);
    assertEq(underlying.balanceOf(relayer), fee + subsidy);
    assertEq(underlying.balanceOf(address(sm)), 0);
    assertEq(underlying.balanceOf(address(pool)), 0);
  }

  function test_revertsWithoutSubsidyManager() external {
    vm.expectRevert(Errors.Pool__MissingSubsidyManager.selector);
    vm.prank(depositor);
    pool.relayedDeposit(address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(0), address(feeStore));
  }

  function test_revertsWhenAmountBelowFee() external {
    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, fee - 1, fee));
    vm.prank(depositor);
    pool.relayedDeposit(
      address(underlying), relayer, fee - 1, RECIPIENT_HASH, address(subsidyManager), address(feeStore)
    );
  }

  function test_revertsWhenAmountEqualsFee() external {
    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, fee, fee));
    vm.prank(depositor);
    pool.relayedDeposit(address(underlying), relayer, fee, RECIPIENT_HASH, address(subsidyManager), address(feeStore));
  }

  function test_revertsWithoutDepositFeeStore() external {
    vm.expectRevert(Errors.Pool__MissingDepositFeeStore.selector);
    vm.prank(depositor);
    pool.relayedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(subsidyManager), address(0)
    );
  }

  function test_relayedDepositRevertsForUnregisteredToken() external {
    TestERC20 other = new TestERC20("Other", "OTH", address(this));
    other.mint(depositor, DEPOSIT_AMOUNT);
    vm.prank(depositor);
    other.approve(address(pool), type(uint256).max);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(other)));
    vm.prank(depositor);
    pool.relayedDeposit(
      address(other), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(subsidyManager), address(feeStore)
    );
  }

  function test_rollupVersionMatchesPinnedRollup() external view {
    assertEq(pool.rollupVersion(), ROLLUP_VERSION);
  }
}
