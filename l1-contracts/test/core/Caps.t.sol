// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {Caps} from "@core/Caps.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";
import {Errors} from "@core/lib/Errors.sol";

contract CapsHarness is Caps {
  constructor(uint256 _rate, uint256 _globalLimit) Caps(_rate, _globalLimit) {}

  function markUsage(uint256 _amount) external {
    _markUsage(_amount);
  }
}

contract CapsTest is Test {
  CapsHarness internal caps;

  uint256 internal constant RATE = 1 ether;
  uint256 internal constant GLOBAL_LIMIT = 10_000 ether;

  function setUp() public {
    caps = new CapsHarness(RATE, GLOBAL_LIMIT);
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
    caps.markUsage(OxideConstants.TX_AMOUNT_CAP + 1);
  }

  function test_markUsage_revertsWhenOverGlobalLimit() public {
    uint256 drained;
    while (drained + OxideConstants.TX_AMOUNT_CAP <= GLOBAL_LIMIT) {
      caps.markUsage(OxideConstants.TX_AMOUNT_CAP);
      drained += OxideConstants.TX_AMOUNT_CAP;
    }
    // Empty the sub-cap remainder so the bucket is exactly zero, then one more unit must revert.
    uint256 remaining = GLOBAL_LIMIT - drained;
    if (remaining > 0) {
      caps.markUsage(remaining);
    }
    vm.expectRevert(Errors.Caps__GlobalLimitSurpassed.selector);
    caps.markUsage(1);
  }

  function test_rateAccrual_capsAtGlobalLimit() public {
    caps.markUsage(OxideConstants.TX_AMOUNT_CAP);
    uint256 afterUse = caps.getCurrentAvailable();
    assertEq(afterUse, GLOBAL_LIMIT - OxideConstants.TX_AMOUNT_CAP);

    vm.warp(block.timestamp + 10);
    assertEq(caps.getCurrentAvailable(), GLOBAL_LIMIT - OxideConstants.TX_AMOUNT_CAP + 10 * RATE);

    vm.warp(block.timestamp + 1_000_000);
    assertEq(caps.getCurrentAvailable(), GLOBAL_LIMIT);
  }
}
