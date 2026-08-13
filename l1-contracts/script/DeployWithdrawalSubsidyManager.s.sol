// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {Ownable} from "@oz/access/Ownable.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";

/**
 * @title DeployWithdrawalSubsidyManager
 * @notice Deploy a `WithdrawalSubsidyManager` for a portal and set its pricing from env. Everything is a
 *         governance choice: the gas price at which each operation type starts drawing subsidy and how much any one
 *         operation may cost the manager. The ETH→token rate is priced live from the Chainlink ETH/USD feed at
 *         `OXIDE_PRICE_FEED`.
 *
 * @dev    Deploy:
 *        OXIDE_OWNER=0x.. OXIDE_PORTAL=0x.. OXIDE_PRICE_FEED=0x.. \
 *        OXIDE_WITHDRAWAL_SUBSIDY_START_PRICE_WEI=.. OXIDE_PROVER_CLAIM_SUBSIDY_START_PRICE_WEI=.. \
 *        OXIDE_REFUND_SUBSIDY_START_PRICE_WEI=.. \
 *        OXIDE_MAX_SUBSIDY_PER_WITHDRAWAL=.. OXIDE_MAX_SUBSIDY_PER_PROVER_CLAIM=.. \
 *        OXIDE_MAX_SUBSIDY_PER_REFUND=.. \
 *        forge script script/DeployWithdrawalSubsidyManager.s.sol:DeployWithdrawalSubsidyManager \
 *          --rpc-url "$L1_RPC_URL" --account oxide-deployer --broadcast
 *
 *      An unset cap deploys the manager switched off for the operation types it covers: they quote zero until
 *      the owner sets one.
 */
contract DeployWithdrawalSubsidyManager is Script {
  struct BusinessParams {
    address owner;
    address portal;
    address priceFeed;
    WithdrawalSubsidyManager.Pricing pricing;
  }

  function run() external returns (WithdrawalSubsidyManager manager) {
    vm.startBroadcast();

    address deployer = msg.sender;
    BusinessParams memory p = _readBusinessParams(deployer);

    manager = new WithdrawalSubsidyManager(deployer, p.portal, AggregatorV3Interface(p.priceFeed));
    manager.setPricing(p.pricing);

    if (p.owner != deployer) {
      Ownable(address(manager)).transferOwnership(p.owner);
    }

    vm.stopBroadcast();

    console.log("WithdrawalSubsidyManager ", address(manager));
    console.log("  portal                           ", p.portal);
    console.log("  owner                            ", p.owner);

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
    p.owner = vm.envOr("OXIDE_OWNER", _deployer);
    p.portal = vm.envAddress("OXIDE_PORTAL");
    p.priceFeed = vm.envAddress("OXIDE_PRICE_FEED");

    p.pricing = WithdrawalSubsidyManager.Pricing({
      withdrawalSubsidyStartPriceWei: vm.envOr("OXIDE_WITHDRAWAL_SUBSIDY_START_PRICE_WEI", uint256(0)),
      proverClaimSubsidyStartPriceWei: vm.envOr("OXIDE_PROVER_CLAIM_SUBSIDY_START_PRICE_WEI", uint256(0)),
      refundSubsidyStartPriceWei: vm.envOr("OXIDE_REFUND_SUBSIDY_START_PRICE_WEI", uint256(0)),
      maxSubsidyPerWithdrawal: vm.envOr("OXIDE_MAX_SUBSIDY_PER_WITHDRAWAL", uint256(0)),
      maxSubsidyPerProverClaim: vm.envOr("OXIDE_MAX_SUBSIDY_PER_PROVER_CLAIM", uint256(0)),
      maxSubsidyPerRefund: vm.envOr("OXIDE_MAX_SUBSIDY_PER_REFUND", uint256(0))
    });
  }
}
