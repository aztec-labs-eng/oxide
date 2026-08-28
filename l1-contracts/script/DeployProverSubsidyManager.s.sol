// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {Ownable} from "@oz/access/Ownable.sol";
import {ProverSubsidyManager} from "@periphery/ProverSubsidyManager.sol";

/// @notice Deploys one prover subsidy manager for one Portal.
contract DeployProverSubsidyManager is Script {
  struct BusinessParams {
    address postDeployOwner;
    address portal;
    uint256 subsidyPerProverClaim;
  }

  function run() external returns (ProverSubsidyManager proverManager) {
    vm.startBroadcast();

    address deployer = msg.sender;
    BusinessParams memory p = _readBusinessParams(deployer);
    proverManager = new ProverSubsidyManager(deployer, p.portal);
    proverManager.setSubsidyPerClaim(p.subsidyPerProverClaim);

    if (p.postDeployOwner != deployer) {
      Ownable(address(proverManager)).transferOwnership(p.postDeployOwner);
    }

    vm.stopBroadcast();

    console.log("ProverSubsidyManager", address(proverManager));
    console.log("  portal          ", p.portal);
    console.log("  owner           ", p.postDeployOwner);

    _writeManifest(address(proverManager));
  }

  function _writeManifest(address _proverManager) internal {
    string memory manifestPath =
      vm.envOr("OXIDE_PROVER_SUBSIDY_MANAGER_MANIFEST_PATH", string("out/oxide-prover-subsidy-manager-manifest.json"));
    string memory json =
      vm.serializeAddress("oxideProverSubsidyManagerManifest", "proverSubsidyManager", _proverManager);
    vm.writeJson(json, manifestPath);
  }

  function _readBusinessParams(address _deployer) internal view returns (BusinessParams memory p) {
    p.postDeployOwner = vm.envOr("OXIDE_POST_DEPLOY_OWNER", vm.envOr("OXIDE_OWNER", _deployer));
    p.portal = vm.envAddress("OXIDE_PORTAL");
    p.subsidyPerProverClaim = vm.envOr("OXIDE_SUBSIDY_PER_PROVER_CLAIM", uint256(0));
  }
}
