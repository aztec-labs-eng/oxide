// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {DeployWithdrawalSubsidyManager} from "../../script/DeployWithdrawalSubsidyManager.s.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";

/// @dev `run()` broadcasts, which tests can't drive; expose the env-driven halves alone.
contract DeployHarness is DeployWithdrawalSubsidyManager {
  function pricing() external view returns (WithdrawalSubsidyManager.Pricing memory) {
    return _readBusinessParams(msg.sender).pricing;
  }

  function businessParams(address _deployer) external view returns (BusinessParams memory) {
    return _readBusinessParams(_deployer);
  }
}

/// @notice Pins prover pricing and final ownership from deployment environment variables.
contract DeployWithdrawalSubsidyManagerTest is Test {
  function setUp() public {
    vm.setEnv("OXIDE_PORTAL", vm.toString(address(0xdead)));
    vm.setEnv("OXIDE_PLAIN_WITHDRAWAL_EXECUTOR", vm.toString(address(0xcafe)));
    vm.setEnv("OXIDE_PRICE_FEED", vm.toString(address(0xfeed)));
  }

  /// @dev One test for both halves: `vm.setEnv` writes the forge process's environment, which every test in
  ///      the run shares, so the defaults can only be read before any test sets the optional keys.
  function test_GivenPricingEnv_ThenDefaultsApplyUntilOverridden() public {
    WithdrawalSubsidyManager.Pricing memory p = new DeployHarness().pricing();

    assertEq(p.subsidyPerProverClaim, 0, "an unset per-claim subsidy deploys prover claims switched off");

    vm.setEnv("OXIDE_SUBSIDY_PER_PROVER_CLAIM", "75000000000000000000");

    p = new DeployHarness().pricing();

    assertEq(p.subsidyPerProverClaim, 75 ether);
  }

  /// `OXIDE_POST_DEPLOY_OWNER` names the account the configured manager moves to, with `OXIDE_OWNER` as the fallback
  /// and the deployer as the last resort. `OXIDE_OWNER` is read here and never written: it is the deploy-time owner
  /// every other suite in the run needs.
  function test_GivenPostDeployOwnerEnv_ThenItOverridesTheOwnerFallback() public {
    DeployHarness harness = new DeployHarness();
    address deployer = address(0xDEE);

    vm.setEnv("OXIDE_POST_DEPLOY_OWNER", vm.toString(address(0xB0B)));
    assertEq(harness.businessParams(deployer).postDeployOwner, address(0xB0B));

    // An empty value reads as unset, and is set here rather than assumed so an exported var cannot skew the test.
    vm.setEnv("OXIDE_POST_DEPLOY_OWNER", "");
    assertEq(harness.businessParams(deployer).postDeployOwner, vm.envOr("OXIDE_OWNER", deployer));
  }
}
