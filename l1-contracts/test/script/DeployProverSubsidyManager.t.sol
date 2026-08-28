// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {DeployProverSubsidyManager} from "../../script/DeployProverSubsidyManager.s.sol";

/// @dev Exposes the env-derived deployment values without broadcasting a deployment.
contract DeployProverSubsidyManagerHarness is DeployProverSubsidyManager {
  function businessParams(address _deployer) external view returns (BusinessParams memory) {
    return _readBusinessParams(_deployer);
  }
}

contract DeployProverSubsidyManagerTest is Test {
  function setUp() public {
    vm.setEnv("OXIDE_PORTAL", vm.toString(address(0xDEAD)));
  }

  function test_GivenConfiguredSubsidy_WhenParamsRead_ThenItUsesTheValue() external {
    vm.setEnv("OXIDE_SUBSIDY_PER_PROVER_CLAIM", "75000000000000000000");
    DeployProverSubsidyManagerHarness harness = new DeployProverSubsidyManagerHarness();

    assertEq(harness.businessParams(address(this)).portal, address(0xDEAD));
    assertEq(harness.businessParams(address(this)).subsidyPerProverClaim, 75 ether);
  }

  function test_GivenPostDeployOwner_WhenParamsRead_ThenItOverridesTheOwnerFallback() external {
    vm.setEnv("OXIDE_POST_DEPLOY_OWNER", vm.toString(address(0xB0B)));
    DeployProverSubsidyManagerHarness harness = new DeployProverSubsidyManagerHarness();

    assertEq(harness.businessParams(address(0xDEE)).postDeployOwner, address(0xB0B));
  }
}
