// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DeployOxide} from "../../script/DeployOxide.s.sol";
import {SubsidyManager} from "@periphery/SubsidyManager.sol";
import {OxidePortal} from "@core/OxidePortal.sol";
import {MockV3Aggregator} from "@test/mocks/MockV3Aggregator.sol";

import {OxidePortalBase} from "../core/OxidePortalBase.t.sol";

/// Runs the deploy script's entrypoints against the mock Aztec fixtures, pinning the script-level
/// wiring the deploy orchestrator relies on (env-var inputs, the token gate, the deposit config).
contract DeployOxideTest is OxidePortalBase {
  function test_runSetsDepositConfig() public {
    // The broadcast sender in a test is forge's default sender; the owner must match it for the
    // in-script owner-only setDepositConfig call, mirroring the real deploy (owner == deployer).
    vm.setEnv("OXIDE_OWNER", vm.toString(DEFAULT_SENDER));
    vm.setEnv("OXIDE_TOKEN", vm.toString(address(underlying)));
    vm.setEnv("OXIDE_CERT_MANAGER", vm.toString(address(certManager)));
    vm.setEnv("OXIDE_NITRO_VALIDATOR", vm.toString(address(nitroValidator)));
    vm.setEnv("OXIDE_REGISTRY", vm.toString(address(registry)));
    vm.setEnv("OXIDE_ROLLUP_VERSION", vm.toString(ROLLUP_VERSION));
    vm.setEnv("OXIDE_PRICE_FEED", vm.toString(address(new MockV3Aggregator(8, 2500e8))));
    vm.setEnv("OXIDE_MANIFEST_PATH", "out/test-oxide-deploy-manifest.json");

    (OxidePortal deployedPortal,, address subsidyManagerAddr,,,) = new DeployOxide().run();

    assertEq(address(deployedPortal.UNDERLYING()), address(underlying));
    (uint128 approximateMinProfit, uint128 max) = SubsidyManager(subsidyManagerAddr).$depositConfig();
    assertEq(approximateMinProfit, 0.1e18);
    assertEq(max, 0.5e18);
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
