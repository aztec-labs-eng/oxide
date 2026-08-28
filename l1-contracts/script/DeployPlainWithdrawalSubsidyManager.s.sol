// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {Ownable} from "@oz/access/Ownable.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {PlainWithdrawalSubsidyManager} from "@periphery/PlainWithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

/// @notice Deploys one plain withdrawal subsidy manager for one Portal and executor.
contract DeployPlainWithdrawalSubsidyManager is Script {
  struct BusinessParams {
    address postDeployOwner;
    address portal;
    address plainWithdrawalExecutor;
    address priceFeed;
    uint128 maxSubsidy;
  }

  function run() external returns (PlainWithdrawalSubsidyManager manager) {
    vm.startBroadcast();

    address deployer = msg.sender;
    BusinessParams memory p = _readBusinessParams(deployer);
    manager = new PlainWithdrawalSubsidyManager(
      deployer,
      IOxidePortal(p.portal),
      PlainWithdrawalExecutor(p.plainWithdrawalExecutor),
      AggregatorV3Interface(p.priceFeed)
    );
    manager.setPlainWithdrawalConfig(p.maxSubsidy);

    if (p.postDeployOwner != deployer) {
      Ownable(address(manager)).transferOwnership(p.postDeployOwner);
    }

    vm.stopBroadcast();

    console.log("PlainWithdrawalSubsidyManager", address(manager));
    console.log("  portal                     ", p.portal);
    console.log("  executor                   ", p.plainWithdrawalExecutor);
    console.log("  owner                      ", p.postDeployOwner);

    _writeManifest(address(manager));
  }

  function _writeManifest(address _manager) internal {
    string memory manifestPath = vm.envOr(
      "OXIDE_PLAIN_WITHDRAWAL_SUBSIDY_MANAGER_MANIFEST_PATH",
      string("out/oxide-plain-withdrawal-subsidy-manager-manifest.json")
    );
    string memory json =
      vm.serializeAddress("oxidePlainWithdrawalSubsidyManagerManifest", "plainWithdrawalSubsidyManager", _manager);
    vm.writeJson(json, manifestPath);
  }

  function _readBusinessParams(address _deployer) internal view returns (BusinessParams memory p) {
    p.postDeployOwner = vm.envOr("OXIDE_POST_DEPLOY_OWNER", vm.envOr("OXIDE_OWNER", _deployer));
    p.portal = vm.envAddress("OXIDE_PORTAL");
    p.plainWithdrawalExecutor = vm.envAddress("OXIDE_PLAIN_WITHDRAWAL_EXECUTOR");
    p.priceFeed = vm.envAddress("OXIDE_PRICE_FEED");
    p.maxSubsidy = uint128(vm.envOr("OXIDE_PLAIN_WITHDRAWAL_MAX_SUBSIDY", uint256(0)));
  }
}
