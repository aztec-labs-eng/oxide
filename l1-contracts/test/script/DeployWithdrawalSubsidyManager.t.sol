// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {DeployWithdrawalSubsidyManager} from "../../script/DeployWithdrawalSubsidyManager.s.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";

/// @dev `run()` broadcasts, which tests can't drive; expose the pricing assembly alone.
contract DeployHarness is DeployWithdrawalSubsidyManager {
  function pricing() external view returns (WithdrawalSubsidyManager.Pricing memory) {
    return _readBusinessParams(msg.sender).pricing;
  }
}

/// Pins the pricing env-var wiring: a kick-in gas price per operation type plus the caps that bound each one.
contract DeployWithdrawalSubsidyManagerTest is Test {
  function setUp() public {
    vm.setEnv("OXIDE_PORTAL", vm.toString(address(0xdead)));
    vm.setEnv("OXIDE_PRICE_FEED", vm.toString(address(0xfeed)));
  }

  /// @dev One test for both halves: `vm.setEnv` writes the forge process's environment, which every test in
  ///      the run shares, so the defaults can only be read before any test sets the optional keys.
  function test_GivenPricingEnv_ThenDefaultsApplyUntilOverridden() public {
    WithdrawalSubsidyManager.Pricing memory p = new DeployHarness().pricing();

    assertEq(p.withdrawalSubsidyStartPriceWei, 0, "an unset kick-in price subsidizes from 0");
    assertEq(p.proverClaimSubsidyStartPriceWei, 0);
    assertEq(p.refundSubsidyStartPriceWei, 0);
    assertEq(p.maxSubsidyPerWithdrawal, 0, "an unset cap deploys withdrawals switched off");
    assertEq(p.maxSubsidyPerProverClaim, 0, "an unset cap deploys prover claims switched off");
    assertEq(p.maxSubsidyPerRefund, 0, "an unset refund cap deploys refunds switched off");

    vm.setEnv("OXIDE_WITHDRAWAL_SUBSIDY_START_PRICE_WEI", "2000000000");
    vm.setEnv("OXIDE_PROVER_CLAIM_SUBSIDY_START_PRICE_WEI", "5000000000");
    vm.setEnv("OXIDE_REFUND_SUBSIDY_START_PRICE_WEI", "3000000000");
    vm.setEnv("OXIDE_MAX_SUBSIDY_PER_WITHDRAWAL", "60000000000000000000");
    vm.setEnv("OXIDE_MAX_SUBSIDY_PER_PROVER_CLAIM", "75000000000000000000");
    vm.setEnv("OXIDE_MAX_SUBSIDY_PER_REFUND", "90000000000000000000");

    p = new DeployHarness().pricing();

    assertEq(p.withdrawalSubsidyStartPriceWei, 2 gwei);
    assertEq(p.proverClaimSubsidyStartPriceWei, 5 gwei);
    assertEq(p.refundSubsidyStartPriceWei, 3 gwei);
    assertEq(p.maxSubsidyPerWithdrawal, 60 ether);
    assertEq(p.maxSubsidyPerProverClaim, 75 ether);
    assertEq(p.maxSubsidyPerRefund, 90 ether);
  }
}
