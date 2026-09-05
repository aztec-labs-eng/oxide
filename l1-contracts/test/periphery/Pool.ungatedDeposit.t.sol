// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";

/**
 * @notice `Pool.relayedDeposit` has no caller gate. It used to admit only blessed SIPA clones, justified by a farm
 *         attack on a subsidy the Pool no longer prices or pays, and kept afterwards to make the `depositFeeStore`
 *         argument an implementation's immutable rather than a caller's choice. The argument is gone: there is one
 *         fee store per deployment, the Pool pins it, and a parameter carrying a constant is a parameter someone
 *         eventually gets to choose.
 *
 *         What remains is the question the gate was covering for. The bar is `OxidePortal.deposit`, which is
 *         `external` with no caller gate of its own and credits any recipient commitment against the depositor's own
 *         funds. If an arbitrary caller reaching `relayedDeposit` can do nothing the portal would not already let
 *         them do, the gate has no job.
 */
contract PoolUngatedDepositTest is OxidePortalBase {
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;

  address internal attacker = makeAddr("attacker");

  function setUp() public override {
    super.setUp();
    _initialize();
  }

  /// @dev The accounting question: an ungated call must never move more out of the Pool than it put in.
  function test_GivenAnUngatedCaller_ThenThePoolNetsZero() external {
    underlying.mint(attacker, DEPOSIT_AMOUNT);
    uint256 poolBefore = underlying.balanceOf(address(pool));
    uint256 attackerBefore = underlying.balanceOf(attacker);

    vm.startPrank(attacker);
    underlying.approve(address(pool), DEPOSIT_AMOUNT);
    pool.relayedDeposit(address(underlying), attacker, DEPOSIT_AMOUNT, RECIPIENT_HASH);
    vm.stopPrank();

    assertEq(underlying.balanceOf(address(pool)), poolBefore, "the Pool must keep nothing and lose nothing");
    // Out the bridged amount, back the fee it named itself relayer for: an ordinary deposit, made by hand.
    uint256 fee = feeStore.depositFee(underlying);
    assertEq(attackerBefore - underlying.balanceOf(attacker), DEPOSIT_AMOUNT - fee);
  }

  /// @dev The residual question: a Pool holding donated tokens must not let a caller direct them out. The fee is a
  ///      constant its own store sets, so there is no longer any figure a caller can influence at all.
  function test_GivenADonatedBalance_ThenAnUngatedCallerCannotReachIt() external {
    uint256 donation = 500 ether;
    underlying.mint(address(pool), donation);
    underlying.mint(attacker, DEPOSIT_AMOUNT);
    uint256 attackerBefore = underlying.balanceOf(attacker);

    vm.startPrank(attacker);
    underlying.approve(address(pool), DEPOSIT_AMOUNT);
    pool.relayedDeposit(address(underlying), attacker, DEPOSIT_AMOUNT, RECIPIENT_HASH);
    vm.stopPrank();

    assertEq(underlying.balanceOf(address(pool)), donation, "the donation must be untouched");
    assertLt(underlying.balanceOf(attacker), attackerBefore, "the caller must still be out of pocket");
  }

  /// @dev The fee store is the Pool's, so the hostile-store route the audit found has nothing to attach to: there
  ///      is no argument, and the constant the Pool reads is the one the deployment set.
  function test_GivenTheFeeStore_ThenNoCallerNamesIt() external view {
    assertEq(pool.DEPOSIT_FEE_STORE(), address(feeStore));
  }

  /// @dev The bar. Whatever an ungated `relayedDeposit` gives a caller, a direct `OxidePortal.deposit` already gave
  ///      them: the same credit, against their own funds, for less gas and without the Pool. The one difference runs
  ///      against the caller — the Pool skims the deposit fee before bridging.
  function test_GivenTheUngatedPortal_ThenItAlreadyAllowsEverythingThePoolDoes() external {
    uint256 amount = 10 ether;
    uint256 fee = feeStore.depositFee(underlying);

    underlying.mint(attacker, amount);
    vm.startPrank(attacker);
    underlying.approve(address(portal), amount);
    (,, uint256 direct) = portal.deposit(RECIPIENT_HASH, amount);
    vm.stopPrank();

    underlying.mint(attacker, amount);
    vm.startPrank(attacker);
    underlying.approve(address(pool), amount);
    (,, uint256 viaPool) = pool.relayedDeposit(address(underlying), attacker, amount, RECIPIENT_HASH);
    vm.stopPrank();

    console2.log("credited direct", direct, "via pool", viaPool);
    assertEq(direct, amount - portal.FPC_FUNDING_CUT(), "the portal credits the whole deposit less its cut");
    assertEq(viaPool, direct - fee, "the Pool route credits strictly less: it skims the deposit fee first");
  }
}
