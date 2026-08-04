// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DeployOxide} from "../../script/DeployOxide.s.sol";
import {DepositSubsidyManager} from "@periphery/DepositSubsidyManager.sol";
import {DEPOSIT_FEE} from "@periphery/DepositFeeStore.sol";
import {FirstProverProofSubmitter} from "@periphery/FirstProverProofSubmitter.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

import {OxidePortalBase} from "../core/OxidePortalBase.t.sol";

/// Runs the deploy script's entrypoints against the mock Aztec fixtures, pinning the env-var
/// wiring, the token gate, and the deposit config.
contract DeployOxideTest is OxidePortalBase {
  function test_runSetsDepositConfig() public {
    // Owner must match the broadcast sender (forge's default here) for the owner-only setDepositConfig call.
    vm.setEnv("OXIDE_OWNER", vm.toString(DEFAULT_SENDER));
    vm.setEnv("OXIDE_TOKEN", vm.toString(address(underlying)));
    vm.setEnv("OXIDE_CERT_MANAGER", vm.toString(address(certManager)));
    vm.setEnv("OXIDE_NITRO_VALIDATOR", vm.toString(address(nitroValidator)));
    vm.setEnv("OXIDE_REGISTRY", vm.toString(address(registry)));
    vm.setEnv("OXIDE_ROLLUP_VERSION", vm.toString(ROLLUP_VERSION));
    vm.setEnv("OXIDE_PRICE_FEED", vm.toString(address(new MockV3Aggregator(8, 2500e8))));
    vm.setEnv("OXIDE_MANIFEST_PATH", "out/test-oxide-deploy-manifest.json");
    // Deposit-subsidy config now arrives via env (populated from deploy/pricing/<env>.json); no in-script defaults.
    vm.setEnv("OXIDE_DEPOSIT_MIN_PROFIT", vm.toString(uint256(0.1e18)));
    vm.setEnv("OXIDE_DEPOSIT_MAX", vm.toString(uint256(0.5e18)));
    vm.setEnv("OXIDE_DEPOSIT_MIN_FEE", vm.toString(uint256(DEPOSIT_FEE)));

    DeployOxide.Deployment memory d = new DeployOxide().run();

    assertEq(address(OxidePortal(d.portal).UNDERLYING()), address(underlying));
    (uint128 approximateMinProfit, uint128 max, uint128 minFee) =
      DepositSubsidyManager(d.depositSubsidyManager).$depositConfig();
    assertEq(approximateMinProfit, 0.1e18);
    assertEq(max, 0.5e18);
    assertEq(minFee, DEPOSIT_FEE);
    assertTrue(d.operationExecutor.code.length > 0);
    assertEq(address(FirstProverProofSubmitter(d.firstProverProofSubmitter).ROLLUP()), address(rollup));
    assertEq(address(FirstProverProofSubmitter(d.firstProverProofSubmitter).POOL()), d.pool);
  }

  function test_versionIndependentDeploySkipsTokenWhenGatedOff() public {
    vm.setEnv("OXIDE_DEPLOY_TOKEN", "false");
    (address token, address certManagerAddr, address nitroValidatorAddr) =
      new DeployOxide().deployVersionIndependentContracts();
    assertEq(token, address(0));
    assertTrue(certManagerAddr.code.length > 0);
    assertTrue(nitroValidatorAddr.code.length > 0);

    vm.setEnv("OXIDE_DEPLOY_TOKEN", "true");
    (token,,) = new DeployOxide().deployVersionIndependentContracts();
    assertTrue(token.code.length > 0);
  }
}
