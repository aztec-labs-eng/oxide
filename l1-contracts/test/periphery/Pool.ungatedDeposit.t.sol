// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {IDepositFeeStore} from "@periphery/interfaces/IDepositFeeStore.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {Errors} from "@periphery/Errors.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";

/// @dev A fee store an ungated caller would name if it could: it takes everything the deposit is worth bar the
///      minimum the portal will accept, and hands it to the relayer the same caller names.
contract GreedyFeeStore is IDepositFeeStore {
  uint256 public fee;

  function set(uint256 _fee) external {
    fee = _fee;
  }

  function depositFee(IERC20) external view override returns (uint256) {
    return fee;
  }
}

/**
 * @notice `Pool._requireSIPACaller` admits only blessed SIPA clones. This suite asks what the gate is still worth
 *         now that the subsidy has left the Pool — the comment justifying it cites a farm attack on a subsidy the
 *         Pool no longer prices or pays.
 *
 *         The gate is simulated away by mocking the factory's answer, which is the strongest form of the question:
 *         what could an arbitrary caller extract if the gate were simply deleted?
 */
contract PoolUngatedDepositTest is OxidePortalBase {
  bytes32 internal constant RECIPIENT_HASH = keccak256("recipient");
  uint256 internal constant DEPOSIT_AMOUNT = 100 ether;

  address internal attacker = makeAddr("attacker");
  address internal honest = makeAddr("honest");

  function setUp() public override {
    super.setUp();
    _initialize();
    // The gate answers yes to anyone, so every test below is the deleted-gate world.
    vm.mockCall(address(sipaFactory), abi.encodeWithSelector(SIPAFactory.isBlessed.selector), abi.encode(true));
  }

  /// @dev The accounting question: does an ungated call ever move more out of the Pool than it put in?
  function test_GivenAnUngatedCaller_ThenThePoolNetsZero() external {
    underlying.mint(attacker, DEPOSIT_AMOUNT);
    uint256 poolBefore = underlying.balanceOf(address(pool));
    uint256 attackerBefore = underlying.balanceOf(attacker);

    vm.startPrank(attacker);
    underlying.approve(address(pool), DEPOSIT_AMOUNT);
    pool.relayedDeposit(address(underlying), attacker, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(feeStore));
    vm.stopPrank();

    assertEq(underlying.balanceOf(address(pool)), poolBefore, "the Pool must keep nothing and lose nothing");
    // The caller is out the bridged amount and back the fee: an ordinary deposit, made by hand.
    uint256 fee = feeStore.depositFee(underlying);
    assertEq(attackerBefore - underlying.balanceOf(attacker), DEPOSIT_AMOUNT - fee);
  }

  /// @dev The residual question: a Pool holding donated tokens must not let a caller direct them out. The fee is
  ///      bounded by the deposit the caller just made, so the most a greedy store can send back is what came in.
  function test_GivenADonatedBalance_ThenAGreedyFeeStoreCannotReachIt() external {
    uint256 donation = 500 ether;
    underlying.mint(address(pool), donation);
    underlying.mint(attacker, DEPOSIT_AMOUNT);

    GreedyFeeStore greedy = new GreedyFeeStore();
    // Everything but the portal's minimum, which is the most `depositAmount > fee` and the FPC cut allow.
    greedy.set(DEPOSIT_AMOUNT - portal.FPC_FUNDING_CUT() - 1);
    uint256 attackerBefore = underlying.balanceOf(attacker);

    vm.startPrank(attacker);
    underlying.approve(address(pool), DEPOSIT_AMOUNT);
    pool.relayedDeposit(address(underlying), attacker, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(greedy));
    vm.stopPrank();

    assertEq(underlying.balanceOf(address(pool)), donation, "the donation must be untouched");
    assertLt(underlying.balanceOf(attacker), attackerBefore, "the caller must still be out of pocket");
    console2.log("attacker net", attackerBefore - underlying.balanceOf(attacker));
  }

  /// @dev The greedy store cannot take more than the deposit either: the Pool refuses a fee at or above it.
  function test_GivenAFeeAtTheDeposit_ThenTheCallReverts() external {
    underlying.mint(attacker, DEPOSIT_AMOUNT);
    GreedyFeeStore greedy = new GreedyFeeStore();
    greedy.set(DEPOSIT_AMOUNT);

    vm.startPrank(attacker);
    underlying.approve(address(pool), DEPOSIT_AMOUNT);
    vm.expectRevert(abi.encodeWithSelector(Errors.Pool__DepositBelowFee.selector, DEPOSIT_AMOUNT, DEPOSIT_AMOUNT));
    pool.relayedDeposit(address(underlying), attacker, DEPOSIT_AMOUNT, RECIPIENT_HASH, address(greedy));
    vm.stopPrank();
  }

  /// @dev The griefing question: the deposit cap is the one shared resource here, and `OxidePortal.deposit` is
  ///      `external` with no caller gate of its own. Anyone can already exhaust the cap without touching the Pool,
  ///      and more cheaply, so the Pool's gate protects nothing a direct call does not already reach.
  function test_GivenTheDepositCap_ThenTheDirectPortalCallExhaustsItToo() external {
    uint256 amount = 10 ether;
    underlying.mint(attacker, amount);

    vm.startPrank(attacker);
    underlying.approve(address(portal), amount);
    // No SIPA, no Pool, no gate: straight at the portal.
    (,, uint256 credited) = portal.deposit(RECIPIENT_HASH, amount);
    vm.stopPrank();

    assertEq(credited, amount - portal.FPC_FUNDING_CUT(), "the cap is consumed by an ungated direct call");
  }
}
