// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {Ownable} from "@oz/access/Ownable.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";

/**
 * @title DeployWithdrawalSubsidyManager
 * @notice Deploy a `WithdrawalSubsidyManager` for a Portal and configure prover-claim pricing.
 *
 *         The manager is deployed owned by the deployer so the pricing call passes, then moved to
 *         `OXIDE_POST_DEPLOY_OWNER` (falling back to `OXIDE_OWNER`, then the deployer).
 *
 * @dev    Deploy:
 *        OXIDE_POST_DEPLOY_OWNER=0x.. OXIDE_PORTAL=0x.. \
 *        OXIDE_SUBSIDY_PER_PROVER_CLAIM=.. \
 *        forge script script/DeployWithdrawalSubsidyManager.s.sol:DeployWithdrawalSubsidyManager \
 *          --rpc-url "$L1_RPC_URL" --account oxide-deployer --broadcast
 *
 *      An unset per-claim subsidy leaves prover subsidies switched off.
 */
contract DeployWithdrawalSubsidyManager is Script {
  struct BusinessParams {
    address postDeployOwner;
    address portal;
    address depositRouter;
    WithdrawalSubsidyManager.Pricing pricing;
  }

  function run() external returns (WithdrawalSubsidyManager manager) {
    vm.startBroadcast();

    address deployer = msg.sender;
    BusinessParams memory p = _readBusinessParams(deployer);

    manager = new WithdrawalSubsidyManager(deployer, p.portal, p.depositRouter);
    manager.setPricing(p.pricing);

    // Pricing first: `setPricing` is owner-only, so the manager can only move after it is configured.
    if (p.postDeployOwner != deployer) {
      Ownable(address(manager)).transferOwnership(p.postDeployOwner);
    }

    vm.stopBroadcast();

    console.log("WithdrawalSubsidyManager ", address(manager));
    console.log("  portal                           ", p.portal);
    console.log("  owner                            ", p.postDeployOwner);

    _writeManifest(address(manager));
  }

  /// @dev Write the deployed manager address so the deploy orchestrator reads it back typed instead of
  ///      grepping console output. Path is overridable for the driver's control.
  function _writeManifest(address _manager) internal {
    string memory manifestPath =
      vm.envOr("OXIDE_SUBSIDY_MANAGER_MANIFEST_PATH", string("out/oxide-subsidy-manager-manifest.json"));
    string memory obj = "oxideSubsidyManagerManifest";
    string memory json = vm.serializeAddress(obj, "withdrawalSubsidyManager", _manager);
    vm.writeJson(json, manifestPath);
  }

  function _readBusinessParams(address _deployer) internal view returns (BusinessParams memory p) {
    // Account the manager moves to once this script sets its pricing: the long-term owner, which can retune the
    // pricing and defund the manager. `OXIDE_OWNER` is the fallback, and the deployer the last resort — with neither
    // var set the manager stays where the deploy left it.
    p.postDeployOwner = vm.envOr("OXIDE_POST_DEPLOY_OWNER", vm.envOr("OXIDE_OWNER", _deployer));
    p.portal = vm.envAddress("OXIDE_PORTAL");
    p.depositRouter = vm.envAddress("OXIDE_DEPOSIT_ROUTER");

    p.pricing =
      WithdrawalSubsidyManager.Pricing({subsidyPerProverClaim: vm.envOr("OXIDE_SUBSIDY_PER_PROVER_CLAIM", uint256(0))});
  }
}
