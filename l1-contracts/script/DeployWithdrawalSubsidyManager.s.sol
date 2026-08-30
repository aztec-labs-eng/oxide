// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {Ownable} from "@oz/access/Ownable.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

contract DeployWithdrawalSubsidyManager is Script {
  struct BusinessParams {
    address postDeployOwner;
    address portal;
    address plainWithdrawalExecutor;
    address priceFeed;
    WithdrawalSubsidyManager.Pricing pricing;
  }

  function run() external returns (WithdrawalSubsidyManager manager) {
    vm.startBroadcast();

    address deployer = msg.sender;
    BusinessParams memory p = _readBusinessParams(deployer);

    manager =
      new WithdrawalSubsidyManager(deployer, p.portal, p.plainWithdrawalExecutor, AggregatorV3Interface(p.priceFeed));
    manager.setPricing(p.pricing);

    if (p.postDeployOwner != deployer) {
      Ownable(address(manager)).transferOwnership(p.postDeployOwner);
    }

    vm.stopBroadcast();

    console.log("WithdrawalSubsidyManager ", address(manager));
    console.log("  portal                           ", p.portal);
    console.log("  plain withdrawal executor        ", p.plainWithdrawalExecutor);
    console.log("  owner                            ", p.postDeployOwner);

    _writeManifest(address(manager));
  }

  function _writeManifest(address _manager) internal {
    string memory manifestPath =
      vm.envOr("OXIDE_SUBSIDY_MANAGER_MANIFEST_PATH", string("out/oxide-subsidy-manager-manifest.json"));
    string memory obj = "oxideSubsidyManagerManifest";
    string memory json = vm.serializeAddress(obj, "withdrawalSubsidyManager", _manager);
    vm.writeJson(json, manifestPath);
  }

  function _readBusinessParams(address _deployer) internal view returns (BusinessParams memory p) {
    p.postDeployOwner = vm.envOr("OXIDE_POST_DEPLOY_OWNER", vm.envOr("OXIDE_OWNER", _deployer));
    p.portal = vm.envAddress("OXIDE_PORTAL");
    p.plainWithdrawalExecutor = vm.envAddress("OXIDE_PLAIN_WITHDRAWAL_EXECUTOR");
    p.priceFeed = vm.envAddress("OXIDE_PRICE_FEED");

    p.pricing = WithdrawalSubsidyManager.Pricing({
      withdrawalSubsidyStartPriceWei: vm.envOr("OXIDE_WITHDRAWAL_SUBSIDY_START_PRICE_WEI", uint256(0)),
      refundSubsidyStartPriceWei: vm.envOr("OXIDE_REFUND_SUBSIDY_START_PRICE_WEI", uint256(0)),
      maxSubsidyPerWithdrawal: vm.envOr("OXIDE_MAX_SUBSIDY_PER_WITHDRAWAL", uint256(0)),
      maxSubsidyPerRefund: vm.envOr("OXIDE_MAX_SUBSIDY_PER_REFUND", uint256(0)),
      subsidyPerProverClaim: vm.envOr("OXIDE_SUBSIDY_PER_PROVER_CLAIM", uint256(0))
    });
  }
}
