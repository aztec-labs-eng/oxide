// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Test} from "forge-std/Test.sol";

import {DeploySubsidies} from "../../script/DeploySubsidies.s.sol";

contract DeployHarness is DeploySubsidies {
  function params() external view returns (BusinessParams memory) {
    return _readBusinessParams(msg.sender);
  }

  function businessParams(address _deployer) external view returns (BusinessParams memory) {
    return _readBusinessParams(_deployer);
  }
}

contract DeploySubsidiesTest is Test {
  function setUp() public {
    vm.setEnv("OXIDE_PORTAL", vm.toString(address(0xdead)));
    vm.setEnv("OXIDE_PRICE_FEED", vm.toString(address(0xfeed)));
    vm.setEnv("OXIDE_PLAIN_WITHDRAWAL_EXECUTOR", vm.toString(address(0xE5EC)));
  }

  function test_GivenPricingEnv_ThenDefaultsApplyUntilOverridden() public {
    DeploySubsidies.BusinessParams memory p = new DeployHarness().params();

    assertEq(p.withdrawal.startPriceWei, 0, "an unset kick-in price subsidizes from 0");
    assertEq(p.refund.startPriceWei, 0);
    assertEq(p.withdrawal.maxSubsidy, 0, "an unset cap deploys withdrawals switched off");
    assertEq(p.refund.maxSubsidy, 0, "an unset refund cap deploys refunds switched off");
    assertEq(p.subsidyPerProverClaim, 0, "an unset per-claim subsidy deploys prover claims switched off");
    assertEq(
      p.plainWithdrawalExecutor, address(0xE5EC), "the executor the withdrawal subsidy binds to comes from the env"
    );

    vm.setEnv("OXIDE_WITHDRAWAL_SUBSIDY_START_PRICE_WEI", "2000000000");
    vm.setEnv("OXIDE_REFUND_SUBSIDY_START_PRICE_WEI", "3000000000");
    vm.setEnv("OXIDE_MAX_SUBSIDY_PER_WITHDRAWAL", "60000000000000000000");
    vm.setEnv("OXIDE_MAX_SUBSIDY_PER_REFUND", "90000000000000000000");
    vm.setEnv("OXIDE_SUBSIDY_PER_PROVER_CLAIM", "75000000000000000000");
    vm.setEnv("OXIDE_PLAIN_WITHDRAWAL_EXECUTOR", vm.toString(address(0xBEEF)));

    p = new DeployHarness().params();

    assertEq(p.withdrawal.startPriceWei, 2 gwei);
    assertEq(p.refund.startPriceWei, 3 gwei);
    assertEq(p.withdrawal.maxSubsidy, 60 ether);
    assertEq(p.refund.maxSubsidy, 90 ether);
    assertEq(p.subsidyPerProverClaim, 75 ether);
    assertEq(p.plainWithdrawalExecutor, address(0xBEEF));
  }

  function test_GivenPostDeployOwnerEnv_ThenItOverridesTheOwnerFallback() public {
    DeployHarness harness = new DeployHarness();
    address deployer = address(0xDEE);

    vm.setEnv("OXIDE_POST_DEPLOY_OWNER", vm.toString(address(0xB0B)));
    assertEq(harness.businessParams(deployer).postDeployOwner, address(0xB0B));

    vm.setEnv("OXIDE_POST_DEPLOY_OWNER", "");
    assertEq(harness.businessParams(deployer).postDeployOwner, vm.envOr("OXIDE_OWNER", deployer));
  }
}
