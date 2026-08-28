// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";

import {DeployPlainWithdrawalSubsidyManager} from "../../script/DeployPlainWithdrawalSubsidyManager.s.sol";

/// @dev Exposes environment-derived values without deploying a contract.
contract DeployPlainWithdrawalSubsidyManagerHarness is DeployPlainWithdrawalSubsidyManager {
  function businessParams(address _deployer) external view returns (BusinessParams memory) {
    return _readBusinessParams(_deployer);
  }
}

contract DeployPlainWithdrawalSubsidyManagerTest is Test {
  function setUp() public {
    vm.setEnv("OXIDE_PORTAL", vm.toString(address(0xDEAD)));
    vm.setEnv("OXIDE_PLAIN_WITHDRAWAL_EXECUTOR", vm.toString(address(0xBEEF)));
    vm.setEnv("OXIDE_PRICE_FEED", vm.toString(address(0xCAFE)));
  }

  function test_GivenConfiguredSubsidy_WhenParamsRead_ThenItUsesTheValue() external {
    vm.setEnv("OXIDE_PLAIN_WITHDRAWAL_MAX_SUBSIDY", "75000000000000000000");
    DeployPlainWithdrawalSubsidyManagerHarness harness = new DeployPlainWithdrawalSubsidyManagerHarness();

    DeployPlainWithdrawalSubsidyManager.BusinessParams memory p = harness.businessParams(address(this));
    assertEq(p.portal, address(0xDEAD));
    assertEq(p.plainWithdrawalExecutor, address(0xBEEF));
    assertEq(p.maxSubsidy, 75 ether);

    vm.setEnv("OXIDE_PLAIN_WITHDRAWAL_MAX_SUBSIDY", "");
  }
}
