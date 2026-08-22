// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {TestERC20} from "@aztec/mock/TestERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {Drip} from "@periphery/Drip.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice The Drip releases a fixed fraction of its balance per day to one immutable recipient, with no other path
///         out. These tests prove the schedule, that top-ups do not reset the clock, that no caller can extract
///         faster than the rate, and that funds only ever reach the recipient.
contract DripTest is Test {
  uint256 internal constant RATE_BPS = 1000; // 10% / day
  uint256 internal constant BPS = 10_000;
  uint256 internal constant DAY = 86_400;

  TestERC20 internal token;
  address internal recipient = makeAddr("recipient");
  Drip internal drip;

  function setUp() public {
    vm.warp(1_770_000_000);
    token = new TestERC20("Test", "TST", address(this));
    drip = new Drip(IERC20(address(token)), recipient, RATE_BPS);
  }

  function _fund(uint256 amount) internal {
    token.mint(address(drip), amount);
  }

  // ── construction ──

  function test_constructorSetsImmutables() public view {
    assertEq(address(drip.TOKEN()), address(token));
    assertEq(drip.RECIPIENT(), recipient);
    assertEq(drip.RELEASE_BPS_PER_DAY(), RATE_BPS);
    assertEq(drip.lastReleaseAt(), block.timestamp);
  }

  function test_constructorRejectsZeroToken() public {
    vm.expectRevert(Errors.Drip__ZeroToken.selector);
    new Drip(IERC20(address(0)), recipient, RATE_BPS);
  }

  function test_constructorRejectsZeroRecipient() public {
    vm.expectRevert(Errors.Drip__ZeroRecipient.selector);
    new Drip(IERC20(address(token)), address(0), RATE_BPS);
  }

  function test_constructorRejectsZeroRate() public {
    vm.expectRevert(Errors.Drip__InvalidRate.selector);
    new Drip(IERC20(address(token)), recipient, 0);
  }

  function test_constructorRejectsRateAboveDenominator() public {
    vm.expectRevert(Errors.Drip__InvalidRate.selector);
    new Drip(IERC20(address(token)), recipient, BPS + 1);
  }

  // ── schedule ──

  function test_releasesFractionPerDay() public {
    _fund(1000 ether);
    skip(1 days);

    assertEq(drip.releasable(), 100 ether); // 10% of 1000
    uint256 released = drip.release();

    assertEq(released, 100 ether);
    assertEq(token.balanceOf(recipient), 100 ether);
    assertEq(token.balanceOf(address(drip)), 900 ether);
    assertEq(drip.lastReleaseAt(), block.timestamp);
  }

  function test_releaseIsLinearInElapsedTime() public {
    _fund(1000 ether);
    skip(12 hours); // half a day -> half the daily fraction
    assertEq(drip.releasable(), 50 ether);
  }

  function test_releaseCompoundsOnRemainingBalance() public {
    _fund(1000 ether);
    skip(1 days);
    drip.release(); // 100 out, 900 left
    skip(1 days);
    // 10% of the *remaining* 900.
    assertEq(drip.releasable(), 90 ether);
  }

  function test_releaseCapsAtBalanceForLongElapsed() public {
    _fund(1000 ether);
    skip(100 days); // 100 * 10% = 1000% -> capped at the whole balance
    assertEq(drip.releasable(), 1000 ether);
    drip.release();
    assertEq(token.balanceOf(recipient), 1000 ether);
    assertEq(token.balanceOf(address(drip)), 0);
  }

  function test_releaseWithNoBalanceIsNoop() public {
    skip(1 days);
    assertEq(drip.release(), 0);
    assertEq(token.balanceOf(recipient), 0);
  }

  // ── custody: recipient-only, no other path ──

  function test_allReleasedValueReachesRecipientOnly() public {
    _fund(500 ether);
    skip(3 days);
    uint256 before = token.balanceOf(recipient);
    uint256 released = drip.release();
    // Every released wei landed on the fixed recipient; the Drip has no other transfer path.
    assertEq(token.balanceOf(recipient) - before, released);
  }

  // ── top-up does not reset the clock ──

  function test_topUpDoesNotResetSchedule() public {
    _fund(1000 ether);
    skip(1 days);
    drip.release(); // 900 left, lastReleaseAt = now

    // A top-up is a bare ERC20 transfer; it touches no Drip function, so it cannot move `lastReleaseAt`.
    uint256 anchorBefore = drip.lastReleaseAt();
    _fund(1000 ether); // balance now 1900
    assertEq(drip.lastReleaseAt(), anchorBefore);

    skip(1 days);
    // 10% of the whole current balance (1900), i.e. the top-up rides the same rate, not a fresh vest.
    assertEq(drip.releasable(), 190 ether);
  }

  // ── no path drains faster than the rate ──

  function test_secondReleaseInSameBlockYieldsNothing() public {
    _fund(1000 ether);
    skip(1 days);
    drip.release();
    // No time has passed since the first release: the elapsed factor is zero.
    assertEq(drip.releasable(), 0);
    assertEq(drip.release(), 0);
  }

  /// @dev Splitting a window into many releases never extracts more than one release over the whole window — the
  ///      fraction compounds on an ever-smaller balance, so frequent calling only lowers throughput.
  function test_frequentReleasesDoNotBeatOneBigRelease() public {
    _fund(1000 ether);

    // Reference: a single release after 5 days.
    uint256 snap = vm.snapshotState();
    skip(5 days);
    uint256 oneShot = drip.release();
    vm.revertToState(snap);

    // Many small releases across the same 5 days.
    uint256 totalDripped;
    for (uint256 i = 0; i < 5; i++) {
      skip(1 days);
      totalDripped += drip.release();
    }

    assertLe(totalDripped, oneShot, "splitting the window must not beat a single release");
  }

  /// @dev The rate is an upper bound: a single release never exceeds `RATE_BPS` of the balance-at-release per day.
  function testFuzz_neverExceedsRatePerDay(uint256 amount, uint256 elapsed) public {
    amount = bound(amount, 0, 1e30);
    elapsed = bound(elapsed, 0, 365 days);
    _fund(amount);
    uint256 balance = token.balanceOf(address(drip));
    skip(elapsed);

    uint256 releasable = drip.releasable();
    uint256 rateCeiling = (balance * RATE_BPS * elapsed) / (BPS * DAY);
    if (rateCeiling > balance) rateCeiling = balance;

    assertLe(releasable, rateCeiling, "release exceeded the per-day rate");
    assertLe(releasable, balance, "release exceeded the balance");
  }
}
