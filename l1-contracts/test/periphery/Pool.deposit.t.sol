// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {OxideTestERC20} from "@periphery/OxideTestERC20.sol";
import {Pool} from "@periphery/Pool.sol";
import {ISubsidyManager} from "@periphery/interfaces/ISubsidyManager.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {Ownable} from "@oz/access/Ownable.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors} from "@periphery/Errors.sol";

/// @dev SubsidyManager that grants a fixed top-up and actually pays it out, so the subsidy path can
///      be exercised (the production stub returns 0 and reverts on any non-zero release).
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

  function batchProverSubsidy(address, ITippedPortal.RewardContext[] memory, bool, address)
    external
    pure
    returns (uint256)
  {
    return 0;
  }

  function depositSubsidy(address, IERC20, uint256) external view returns (uint256) {
    return SUBSIDY;
  }

  function release(IERC20 _token, uint256 _amount, address _to) external {
    _token.transfer(_to, _amount);
  }
}

/// @notice Pool's deposit entrypoint: deducts the per-token fee, forwards the remainder into the
///         registered Portal, and pays the relayer the sender-funded fee plus a SubsidyManager-decided
///         top-up — the Pool keeps nothing. Exercises the real `OxidePortal.deposit` rail end to end.
contract PoolDepositTest is OxidePortalBase {
  address internal depositor = makeAddr("depositor");
  address internal relayer = makeAddr("relayer");
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;
  DepositFeeStore internal feeStore;

  function setUp() public override {
    super.setUp();
    _initialize();
    feeStore = new DepositFeeStore(OWNER);
    underlying.mint(depositor, DEPOSIT_AMOUNT);
    vm.prank(depositor);
    underlying.approve(address(pool), type(uint256).max);
  }

  function _setFee(uint256 _fee) internal {
    vm.prank(OWNER);
    feeStore.setDepositFee(IERC20(address(underlying)), _fee);
  }

  function test_setDepositFeeOnlyOwner() external {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, address(this)));
    feeStore.setDepositFee(IERC20(address(underlying)), 1 ether);

    vm.expectEmit(true, true, true, true, address(feeStore));
    emit DepositFeeStore.DepositFeeSet(address(underlying), 3 ether);
    _setFee(3 ether);

    assertEq(feeStore.depositFee(IERC20(address(underlying))), 3 ether);
    assertEq(feeStore.$depositFee(IERC20(address(underlying))), 3 ether);
  }

  function test_zeroFeeForwardsFullBalanceAndPaysNoFee() external {
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.prank(depositor);
    (,, uint256 forwardedAmount) = pool.tippedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(subsidyManager), address(feeStore)
    );

    assertEq(forwardedAmount, DEPOSIT_AMOUNT);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT);
    // No fee and the stub grants no subsidy: relayer unpaid, Pool keeps nothing.
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(relayer), 0);
    assertEq(underlying.balanceOf(depositor), 0);
  }

  function test_feePaidEntirelyToRelayerPoolKeepsNothing() external {
    _setFee(3 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.prank(depositor);
    (,, uint256 forwardedAmount) = pool.tippedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(subsidyManager), address(feeStore)
    );

    assertEq(forwardedAmount, DEPOSIT_AMOUNT - 3 ether);
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - 3 ether);
    // The whole fee ships to the relayer; the Pool skims nothing.
    assertEq(underlying.balanceOf(relayer), 3 ether);
    assertEq(underlying.balanceOf(address(pool)), 0);
  }

  function test_subsidyManagerTopsUpRelayer() external {
    _setFee(1 ether);
    FundedSubsidyManager funded = new FundedSubsidyManager(3 ether);
    underlying.mint(address(funded), 3 ether);
    uint256 portalBefore = underlying.balanceOf(address(portal));

    vm.prank(depositor);
    pool.tippedDeposit(address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(funded), address(feeStore));

    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - 1 ether);
    assertEq(underlying.balanceOf(relayer), 4 ether); // 1 from fee + 3 from subsidy
    assertEq(underlying.balanceOf(address(pool)), 0);
    assertEq(underlying.balanceOf(address(funded)), 0);
  }

  function test_revertsWithoutSubsidyManager() external {
    vm.expectRevert(Errors.Pool__MissingSubsidyManager.selector);
    vm.prank(depositor);
    pool.tippedDeposit(address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(0), address(feeStore));
  }

  function test_revertsWhenAmountBelowFee() external {
    _setFee(DEPOSIT_AMOUNT + 1);
    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, DEPOSIT_AMOUNT, DEPOSIT_AMOUNT + 1));
    vm.prank(depositor);
    pool.tippedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(subsidyManager), address(feeStore)
    );
  }

  function test_revertsWhenAmountEqualsFee() external {
    _setFee(DEPOSIT_AMOUNT);
    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, DEPOSIT_AMOUNT, DEPOSIT_AMOUNT));
    vm.prank(depositor);
    pool.tippedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(subsidyManager), address(feeStore)
    );
  }

  function test_revertsWithoutDepositFeeStore() external {
    vm.expectRevert(Errors.Pool__MissingDepositFeeStore.selector);
    vm.prank(depositor);
    pool.tippedDeposit(
      address(underlying), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(subsidyManager), address(0)
    );
  }

  function test_tippedDepositRevertsForUnregisteredToken() external {
    OxideTestERC20 other = new OxideTestERC20("Other", "OTH", address(this));
    other.mint(depositor, DEPOSIT_AMOUNT);
    vm.prank(depositor);
    other.approve(address(pool), type(uint256).max);

    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__NoPortalForToken.selector, address(other)));
    vm.prank(depositor);
    pool.tippedDeposit(
      address(other), relayer, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(subsidyManager), address(feeStore)
    );
  }

  function test_rollupVersionMatchesPinnedRollup() external view {
    assertEq(pool.rollupVersion(), ROLLUP_VERSION);
  }
}
