// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Test} from "forge-std/Test.sol";
import {Caps} from "@core/Caps.sol";
import {Errors} from "@core/lib/Errors.sol";

contract CapsHarness is Caps {
  constructor(uint128 _txAmountCap, uint256 _rate, uint256 _globalLimit, uint256 _launchAllowance)
    Caps(_txAmountCap, _rate, _globalLimit, _launchAllowance)
  {}

  function markUsage(uint256 _amount) external {
    _markUsage(_amount);
  }
}

contract CapsTest is Test {
  CapsHarness internal caps;
  CapsHarness internal prodCaps;

  uint128 internal constant TX_AMOUNT_CAP = 2583 ether;
  uint256 internal constant RATE = 1 ether;
  uint256 internal constant GLOBAL_LIMIT = 10_000 ether;

  uint256 internal constant PROD_RATE = uint256(50_000 ether) / 86_400;
  uint256 internal constant PROD_GLOBAL_LIMIT = 50_000 ether;

  uint256 internal constant LAUNCH_ALLOWANCE = 4 * 2583 ether + 1 ether;

  function setUp() public {
    caps = new CapsHarness(TX_AMOUNT_CAP, RATE, GLOBAL_LIMIT, 0);
    prodCaps = new CapsHarness(TX_AMOUNT_CAP, PROD_RATE, PROD_GLOBAL_LIMIT, 0);
  }

  function _drain(CapsHarness _caps) internal {
    uint256 limit = _caps.GLOBAL_LIMIT();
    uint256 drained;
    while (drained + TX_AMOUNT_CAP <= limit) {
      _caps.markUsage(TX_AMOUNT_CAP);
      drained += TX_AMOUNT_CAP;
    }
    uint256 remaining = limit - drained;
    if (remaining > 0) {
      _caps.markUsage(remaining);
    }
  }

  function test_startsAtGlobalLimit() public view {
    assertEq(caps.getCurrentAvailable(), GLOBAL_LIMIT);
  }

  function test_markUsage_decreasesAvailable() public {
    caps.markUsage(50 ether);
    assertEq(caps.getCurrentAvailable(), GLOBAL_LIMIT - 50 ether);
  }

  function test_markUsage_revertsWhenOverTxLimit() public {
    vm.expectRevert(Errors.Caps__TxLimitSurpassed.selector);
    caps.markUsage(TX_AMOUNT_CAP + 1);
  }

  function test_markUsage_enforcesEachInstancesOwnTxLimit() public {
    CapsHarness small = new CapsHarness(100 ether, RATE, GLOBAL_LIMIT, 0);
    CapsHarness large = new CapsHarness(200 ether, RATE, GLOBAL_LIMIT, 0);

    small.markUsage(100 ether);
    large.markUsage(200 ether);
    large.markUsage(150 ether);

    vm.expectRevert(Errors.Caps__TxLimitSurpassed.selector);
    small.markUsage(150 ether);
    vm.expectRevert(Errors.Caps__TxLimitSurpassed.selector);
    small.markUsage(100 ether + 1);
    vm.expectRevert(Errors.Caps__TxLimitSurpassed.selector);
    large.markUsage(200 ether + 1);
  }

  function test_markUsage_revertsWhenOverGlobalLimit() public {
    _drain(caps);
    vm.expectRevert(Errors.Caps__GlobalLimitSurpassed.selector);
    caps.markUsage(1);
  }

  function test_rateAccrual_capsAtGlobalLimit() public {
    caps.markUsage(TX_AMOUNT_CAP);
    uint256 afterUse = caps.getCurrentAvailable();
    assertEq(afterUse, GLOBAL_LIMIT - TX_AMOUNT_CAP);

    vm.warp(block.timestamp + 10);
    assertEq(caps.getCurrentAvailable(), GLOBAL_LIMIT - TX_AMOUNT_CAP + 10 * RATE);

    vm.warp(block.timestamp + 1_000_000);
    assertEq(caps.getCurrentAvailable(), GLOBAL_LIMIT);
  }

  function test_prodValues_startsAtGlobalLimit() public view {
    assertEq(prodCaps.getCurrentAvailable(), PROD_GLOBAL_LIMIT);
  }

  function test_prodValues_drainsAndRevertsWhenEmpty() public {
    _drain(prodCaps);
    assertEq(prodCaps.getCurrentAvailable(), 0);
    vm.expectRevert(Errors.Caps__GlobalLimitSurpassed.selector);
    prodCaps.markUsage(1);
  }

  function test_prodValues_refillsOverOneDay() public {
    _drain(prodCaps);
    vm.warp(block.timestamp + 1 days);
    uint256 available = prodCaps.getCurrentAvailable();
    assertEq(available, 86_400 * PROD_RATE);
    assertLt(available, PROD_GLOBAL_LIMIT);
    assertGt(available, PROD_GLOBAL_LIMIT - 0.001 ether);
  }

  function test_prodValues_capsAtGlobalLimit() public {
    _drain(prodCaps);
    vm.warp(block.timestamp + 2 days);
    assertEq(prodCaps.getCurrentAvailable(), PROD_GLOBAL_LIMIT);
  }

  function test_launchAllowance_addsToAvailable() public {
    CapsHarness launch = new CapsHarness(TX_AMOUNT_CAP, RATE, GLOBAL_LIMIT, LAUNCH_ALLOWANCE);
    assertEq(launch.getCurrentAvailable(), GLOBAL_LIMIT + LAUNCH_ALLOWANCE);
  }

  function test_launchAllowance_isUsedBeforeTheGlobalLimit() public {
    CapsHarness launch = new CapsHarness(TX_AMOUNT_CAP, RATE, GLOBAL_LIMIT, LAUNCH_ALLOWANCE);
    for (uint256 i = 0; i < 4; i++) {
      launch.markUsage(TX_AMOUNT_CAP);
    }
    assertEq(launch.$launchAllowanceLeft(), 1 ether);
    assertEq(launch.$cachedAvailable(), GLOBAL_LIMIT);

    launch.markUsage(TX_AMOUNT_CAP);
    assertEq(launch.$launchAllowanceLeft(), 0);
    assertEq(launch.getCurrentAvailable(), GLOBAL_LIMIT - (TX_AMOUNT_CAP - 1 ether));
  }

  function test_launchAllowance_doesNotRefill() public {
    CapsHarness launch = new CapsHarness(TX_AMOUNT_CAP, RATE, GLOBAL_LIMIT, LAUNCH_ALLOWANCE);
    for (uint256 i = 0; i < 5; i++) {
      launch.markUsage(TX_AMOUNT_CAP);
    }
    vm.warp(block.timestamp + 1_000_000);
    assertEq(launch.$launchAllowanceLeft(), 0);
    assertEq(launch.getCurrentAvailable(), GLOBAL_LIMIT);
  }

  function test_launchAllowance_keepsTheTxLimit() public {
    CapsHarness launch = new CapsHarness(TX_AMOUNT_CAP, RATE, GLOBAL_LIMIT, LAUNCH_ALLOWANCE);
    vm.expectRevert(Errors.Caps__TxLimitSurpassed.selector);
    launch.markUsage(TX_AMOUNT_CAP + 1);
  }

  function test_launchAllowance_revertsWhenTheRestExceedsTheGlobalLimit() public {
    CapsHarness launch = new CapsHarness(TX_AMOUNT_CAP, RATE, 100 ether, 50 ether);
    launch.markUsage(140 ether);
    assertEq(launch.getCurrentAvailable(), 10 ether);

    vm.expectRevert(Errors.Caps__GlobalLimitSurpassed.selector);
    launch.markUsage(10 ether + 1);
  }
}
