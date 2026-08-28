// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {Ownable} from "@oz/access/Ownable.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {ProverSubsidyManager} from "@periphery/ProverSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

/**
 * @title DeployWithdrawalSubsidyManager
 * @notice Deploy exit and prover subsidy managers for a Portal from environment values. Everything is a
 *         governance choice: the gas price at which each operation type starts drawing subsidy and how much any one
 *         operation may cost the manager. The ETH→token rate is priced live from the Chainlink ETH/USD feed at
 *         `OXIDE_PRICE_FEED`.
 *
 *         The manager is deployed owned by the deployer so the pricing call passes, then moved to
 *         `OXIDE_POST_DEPLOY_OWNER` (falling back to `OXIDE_OWNER`, then the deployer).
 *
 * @dev    Deploy:
 *        OXIDE_POST_DEPLOY_OWNER=0x.. OXIDE_PORTAL=0x.. OXIDE_PRICE_FEED=0x.. \
 *        OXIDE_WITHDRAWAL_SUBSIDY_START_PRICE_WEI=.. OXIDE_REFUND_SUBSIDY_START_PRICE_WEI=.. \
 *        OXIDE_MAX_SUBSIDY_PER_WITHDRAWAL=.. OXIDE_MAX_SUBSIDY_PER_REFUND=.. OXIDE_SUBSIDY_PER_PROVER_CLAIM=.. \
 *        forge script script/DeployWithdrawalSubsidyManager.s.sol:DeployWithdrawalSubsidyManager \
 *          --rpc-url "$L1_RPC_URL" --account oxide-deployer --broadcast
 *
 *      An unset cap deploys its related manager switched off.
 */
contract DeployWithdrawalSubsidyManager is Script {
  struct BusinessParams {
    address postDeployOwner;
    address portal;
    address priceFeed;
    WithdrawalSubsidyManager.Pricing pricing;
    uint256 subsidyPerProverClaim;
  }

  function run() external returns (WithdrawalSubsidyManager withdrawalManager, ProverSubsidyManager proverManager) {
    vm.startBroadcast();

    address deployer = msg.sender;
    BusinessParams memory p = _readBusinessParams(deployer);

    withdrawalManager = new WithdrawalSubsidyManager(deployer, p.portal, AggregatorV3Interface(p.priceFeed));
    withdrawalManager.setPricing(p.pricing);
    proverManager = new ProverSubsidyManager(deployer, p.portal);
    proverManager.setSubsidyPerClaim(p.subsidyPerProverClaim);

    // Pricing first: `setPricing` is owner-only, so the manager can only move after it is configured.
    if (p.postDeployOwner != deployer) {
      Ownable(address(withdrawalManager)).transferOwnership(p.postDeployOwner);
      Ownable(address(proverManager)).transferOwnership(p.postDeployOwner);
    }

    vm.stopBroadcast();

    console.log("WithdrawalSubsidyManager ", address(withdrawalManager));
    console.log("ProverSubsidyManager     ", address(proverManager));
    console.log("  portal                           ", p.portal);
    console.log("  owner                            ", p.postDeployOwner);

    _writeManifest(address(withdrawalManager), address(proverManager));
  }

  /// @dev Write the deployed manager address so the deploy orchestrator reads it back typed instead of
  ///      grepping console output. Path is overridable for the driver's control.
  function _writeManifest(address _withdrawalManager, address _proverManager) internal {
    string memory manifestPath =
      vm.envOr("OXIDE_SUBSIDY_MANAGER_MANIFEST_PATH", string("out/oxide-subsidy-manager-manifest.json"));
    string memory obj = "oxideSubsidyManagerManifest";
    vm.serializeAddress(obj, "withdrawalSubsidyManager", _withdrawalManager);
    string memory json = vm.serializeAddress(obj, "proverSubsidyManager", _proverManager);
    vm.writeJson(json, manifestPath);
  }

  function _readBusinessParams(address _deployer) internal view returns (BusinessParams memory p) {
    // Account the manager moves to once this script sets its pricing: the long-term owner, which can retune the
    // pricing and defund the manager. `OXIDE_OWNER` is the fallback, and the deployer the last resort — with neither
    // var set the manager stays where the deploy left it.
    p.postDeployOwner = vm.envOr("OXIDE_POST_DEPLOY_OWNER", vm.envOr("OXIDE_OWNER", _deployer));
    p.portal = vm.envAddress("OXIDE_PORTAL");
    p.priceFeed = vm.envAddress("OXIDE_PRICE_FEED");

    p.pricing = WithdrawalSubsidyManager.Pricing({
      withdrawalSubsidyStartPriceWei: vm.envOr("OXIDE_WITHDRAWAL_SUBSIDY_START_PRICE_WEI", uint256(0)),
      refundSubsidyStartPriceWei: vm.envOr("OXIDE_REFUND_SUBSIDY_START_PRICE_WEI", uint256(0)),
      maxSubsidyPerWithdrawal: vm.envOr("OXIDE_MAX_SUBSIDY_PER_WITHDRAWAL", uint256(0)),
      maxSubsidyPerRefund: vm.envOr("OXIDE_MAX_SUBSIDY_PER_REFUND", uint256(0))
    });
    p.subsidyPerProverClaim = vm.envOr("OXIDE_SUBSIDY_PER_PROVER_CLAIM", uint256(0));
  }
}
