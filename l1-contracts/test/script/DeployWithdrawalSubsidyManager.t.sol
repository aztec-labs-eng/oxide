// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {DeployWithdrawalSubsidyManager} from "../../script/DeployWithdrawalSubsidyManager.s.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

/// @dev `run()` broadcasts, which tests can't drive; expose the env-driven halves alone.
contract DeployHarness is DeployWithdrawalSubsidyManager {
  function buildPricing() external view returns (WithdrawalSubsidyManager.Pricing memory) {
    return _buildPricing(_readBusinessParams(msg.sender));
  }

  function readBusinessParams(address _deployer) external view returns (BusinessParams memory) {
    return _readBusinessParams(_deployer);
  }
}

/// Pins the pricing env-var wiring: rail-wide values apply to every selector unless a per-selector
/// override names one. Also pins which account the configured manager ends up with.
contract DeployWithdrawalSubsidyManagerTest is Test {
  function test_buildPricingAppliesPerSelectorOverrides() public {
    vm.setEnv("OXIDE_PORTAL", vm.toString(address(0xdead)));
    vm.setEnv("OXIDE_PRICE_FEED", vm.toString(address(0xfeed)));
    vm.setEnv("OXIDE_PROCESSOR_FIXED_PROFIT", "100");
    vm.setEnv("OXIDE_PROCESSOR_MAX_SUBSIDY", "200");
    vm.setEnv("OXIDE_PROVER_FIXED_PROFIT", "300");
    vm.setEnv("OXIDE_PROVER_MAX_SUBSIDY", "400");
    vm.setEnv("OXIDE_MAX_SUBSIDY_refundFrozenNotes", "5000");
    vm.setEnv("OXIDE_MIN_TIP_refundFrozenDeposit", "7");

    WithdrawalSubsidyManager.Pricing memory pricing = new DeployHarness().buildPricing();

    assertEq(pricing.processor[0].selector, IOxidePortal.withdraw.selector);
    assertEq(pricing.processor[0].config.fixedProfitToken, 100);
    assertEq(pricing.processor[0].config.maxSubsidyToken, 200);
    assertEq(pricing.processor[1].selector, IOxidePortal.refundFrozenNotes.selector);
    assertEq(pricing.processor[1].config.fixedProfitToken, 100); // rail-wide fallback
    assertEq(pricing.processor[1].config.maxSubsidyToken, 5000); // per-selector override
    assertEq(pricing.processor[1].config.minTipToken, 100); // defaults to the resolved profit
    assertEq(pricing.processor[2].config.minTipToken, 7); // per-selector override
    assertEq(pricing.prover[0].selector, IOxidePortal.withdraw.selector);
    assertEq(pricing.prover[0].config.fixedProfitToken, 300);
    assertEq(pricing.prover[0].config.maxSubsidyToken, 400);
    assertEq(pricing.prover[0].config.minTipToken, 300);
  }

  /// `OXIDE_POST_DEPLOY_OWNER` names the account the configured manager moves to, with `OXIDE_OWNER` as the fallback
  /// and the deployer as the last resort. This test reads `OXIDE_OWNER` and never writes it: `vm.setEnv` writes the
  /// process environment that every suite shares.
  function test_readBusinessParamsResolvesPostDeployOwner() public {
    vm.setEnv("OXIDE_PORTAL", vm.toString(address(0xdead)));
    vm.setEnv("OXIDE_PRICE_FEED", vm.toString(address(0xfeed)));
    DeployHarness harness = new DeployHarness();
    address deployer = address(0xDEE);

    vm.setEnv("OXIDE_POST_DEPLOY_OWNER", vm.toString(address(0xB0B)));
    assertEq(harness.readBusinessParams(deployer).postDeployOwner, address(0xB0B));

    // An empty value reads as unset, and is set here rather than assumed so an exported var cannot skew the test.
    vm.setEnv("OXIDE_POST_DEPLOY_OWNER", "");
    assertEq(harness.readBusinessParams(deployer).postDeployOwner, vm.envOr("OXIDE_OWNER", deployer));
  }
}
