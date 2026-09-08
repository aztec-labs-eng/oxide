// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {ISIPA} from "@periphery/interfaces/ISIPA.sol";
import {Errors} from "@periphery/Errors.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";

/**
 * @notice `Pool.relayedDeposit` has no caller gate and takes the fee as a parameter, so an arbitrary caller names
 *         both the fee and the relayer it is paid to. This suite is the argument that this is safe.
 *
 *         The accounting is the whole of it. `_pullDepositAndResolvePortal` takes `amount` from the caller;
 *         `require(depositAmount > fee)` bounds the fee strictly under what was just taken; the portal is sent
 *         `depositAmount - fee` and the relayer the rest. Every path pays out exactly what came in, so a caller
 *         choosing the fee is only splitting its own deposit between the bridge and an address it named. That is
 *         self-harm, not an attack, and the tests below pin it at the boundaries rather than in the middle.
 *
 *         The bar for the missing gate is `OxidePortal.deposit`, which is `external` with no caller gate of its own
 *         and credits any recipient commitment against the depositor's own funds. An ungated `relayedDeposit` gives
 *         a caller strictly less than that.
 *
 *         What the fee parameter must NOT do is reach the subsidy. The manager sizes its quote off
 *         `_sipa.depositFee()` — the blessed implementation's immutable — and never off what the Pool was handed,
 * so
 *         a caller cannot quote one fee to the manager while the Pool charges another. That is the last test here,
 *         and it is the one the whole change rests on.
 */
contract PoolUngatedDepositTest is OxidePortalBase {
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;

  address internal attacker = makeAddr("attacker");

  function setUp() public override {
    super.setUp();
    _initialize();
  }

  /// @dev Deposit `amount` naming `fee`, as `attacker`, and report what the Pool and the caller are left holding.
  function _depositAs(uint256 amount, uint256 fee) internal returns (int256 poolDelta, int256 callerDelta) {
    underlying.mint(attacker, amount);
    uint256 poolBefore = underlying.balanceOf(address(pool));
    uint256 callerBefore = underlying.balanceOf(attacker);

    vm.startPrank(attacker);
    underlying.approve(address(pool), amount);
    pool.relayedDeposit(address(underlying), attacker, amount, RECIPIENT_HASH, fee);
    vm.stopPrank();

    poolDelta = int256(underlying.balanceOf(address(pool))) - int256(poolBefore);
    callerDelta = int256(underlying.balanceOf(attacker)) - int256(callerBefore);
  }

  /// @dev The accounting question: an ungated call must never move more out of the Pool than it put in, at any fee.
  function test_GivenAnyFee_ThenThePoolNetsZeroAndTheCallerIsOutOfPocket() external {
    uint256[5] memory fees = [uint256(0), 1, DEPOSIT_FEE, DEPOSIT_AMOUNT / 2, DEPOSIT_AMOUNT - 1];
    for (uint256 i = 0; i < fees.length; i++) {
      (int256 poolDelta, int256 callerDelta) = _depositAs(DEPOSIT_AMOUNT, fees[i]);
      console2.log("fee", fees[i]);
      console2.logInt(callerDelta);
      assertEq(poolDelta, int256(0), "the Pool must keep nothing and lose nothing");
      // The caller is down the amount it deposited, less the fee it named itself the relayer for. Never up.
      assertEq(callerDelta, -int256(DEPOSIT_AMOUNT - fees[i]), "the caller must be out of pocket by the bridged part");
    }
  }

  /// @dev The most adversarial fee the bound admits: one wei short of the whole deposit. It still only routes the
  ///      caller's own money back to the caller, and the Pool is flat.
  function test_GivenAFeeJustUnderTheDeposit_ThenThePoolStillPaysOutNoMoreThanItTookIn() external {
    (int256 poolDelta, int256 callerDelta) = _depositAs(DEPOSIT_AMOUNT, DEPOSIT_AMOUNT - 1);

    assertEq(poolDelta, int256(0), "the Pool must net zero even at the maximum fee");
    assertEq(callerDelta, -int256(1), "one wei bridged, the rest returned as the fee");
  }

  function test_GivenAFeeEqualToTheDeposit_ThenItReverts() external {
    underlying.mint(attacker, DEPOSIT_AMOUNT);
    vm.startPrank(attacker);
    underlying.approve(address(pool), DEPOSIT_AMOUNT);
    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, DEPOSIT_AMOUNT, DEPOSIT_AMOUNT));
    pool.relayedDeposit(address(underlying), attacker, DEPOSIT_AMOUNT, RECIPIENT_HASH, DEPOSIT_AMOUNT);
    vm.stopPrank();
  }

  /// @dev The residual question: a Pool holding donated tokens must not let any choice of fee direct them out.
  function test_GivenADonatedBalance_ThenNoFeeReachesIt() external {
    uint256 donation = 500 ether;
    underlying.mint(address(pool), donation);

    uint256[4] memory fees = [uint256(0), DEPOSIT_FEE, DEPOSIT_AMOUNT / 2, DEPOSIT_AMOUNT - 1];
    for (uint256 i = 0; i < fees.length; i++) {
      (, int256 callerDelta) = _depositAs(DEPOSIT_AMOUNT, fees[i]);
      assertEq(underlying.balanceOf(address(pool)), donation, "the donation must be untouched");
      assertLt(callerDelta, int256(0), "the caller must still be out of pocket");
    }
  }

  /// @dev The load-bearing one. The fee a sweep charges and the fee the subsidy quotes against are one immutable
  ///      read twice, so a caller cannot present a low fee to the manager to inflate its quote while the Pool
  ///      charges something else. Nothing a caller passes to `relayedDeposit` reaches this number.
  function test_GivenASweep_ThenThePoolsFeeAndTheManagersQuoteAreTheSameNumber() external {
    DepositSIPA sipa = DepositSIPA(
      sipaFactory.deploySIPA(
        address(depositSIPAImplementation),
        keccak256(abi.encode(RECIPIENT_HASH)),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        true
      )
    );
    underlying.mint(address(sipa), DEPOSIT_AMOUNT);

    // What the manager will quote against.
    uint256 quoted = ISIPA(address(sipa)).depositFee();
    assertEq(quoted, depositSIPAImplementation.DEPOSIT_FEE(), "the clone reports its implementation's fee");

    // What the Pool actually charges, observed as the relayer's payout.
    address relayerAddr = makeAddr("sweepRelayer");
    uint256 portalBefore = underlying.balanceOf(address(portal));
    sipa.sweep(address(underlying), relayerAddr, abi.encode(RECIPIENT_HASH), "");

    assertEq(underlying.balanceOf(relayerAddr), quoted, "the Pool charged exactly the fee the manager quotes");
    assertEq(underlying.balanceOf(address(portal)) - portalBefore, DEPOSIT_AMOUNT - quoted, "and bridged the rest");
  }

  /// @dev The bar. Whatever an ungated `relayedDeposit` gives a caller, a direct `OxidePortal.deposit` already gave
  ///      them: the same credit, against their own funds, for less gas and without the Pool. The one difference runs
  ///      against the caller — the Pool skims the fee it was handed before bridging.
  function test_GivenTheUngatedPortal_ThenItAlreadyAllowsEverythingThePoolDoes() external {
    uint256 amount = 10 ether;

    underlying.mint(attacker, amount);
    vm.startPrank(attacker);
    underlying.approve(address(portal), amount);
    (,, uint256 direct) = portal.deposit(RECIPIENT_HASH, amount);
    vm.stopPrank();

    underlying.mint(attacker, amount);
    vm.startPrank(attacker);
    underlying.approve(address(pool), amount);
    (,, uint256 viaPool) = pool.relayedDeposit(address(underlying), attacker, amount, RECIPIENT_HASH, DEPOSIT_FEE);
    vm.stopPrank();

    console2.log("credited direct", direct, "via pool", viaPool);
    assertEq(direct, amount - portal.FPC_FUNDING_CUT(), "the portal credits the whole deposit less its cut");
    assertEq(viaPool, direct - DEPOSIT_FEE, "the Pool route credits strictly less: it skims the fee first");
  }
}
