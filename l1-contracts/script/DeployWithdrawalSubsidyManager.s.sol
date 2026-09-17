// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {Ownable} from "@oz/access/Ownable.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IWithdrawalExecutor} from "@core/interfaces/IWithdrawalExecutor.sol";

contract DeployWithdrawalSubsidyManager is Script {
  uint256 internal constant DEFAULT_WITHDRAWAL_MODELED_GAS = 138_000;
  uint256 internal constant DEFAULT_REFUND_MODELED_GAS = 2_350_000;

  struct BusinessParams {
    address postDeployOwner;
    address portal;
    address priceFeed;
    address plainWithdrawalExecutor;
    WithdrawalSubsidyManager.FlowPricing withdrawal;
    WithdrawalSubsidyManager.FlowPricing refund;
    uint256 subsidyPerProverClaim;
  }

  function run() external returns (WithdrawalSubsidyManager manager) {
    vm.startBroadcast();

    address deployer = msg.sender;
    BusinessParams memory p = _readBusinessParams(deployer);

    manager = new WithdrawalSubsidyManager(deployer, p.portal, AggregatorV3Interface(p.priceFeed));
    manager.setFlowPricing(IWithdrawalExecutor.Flow.Withdrawal, p.withdrawal);
    manager.setFlowPricing(IWithdrawalExecutor.Flow.FrozenNotesRefund, p.refund);
    manager.setFlowPricing(IWithdrawalExecutor.Flow.FrozenDepositRefund, p.refund);
    manager.setFlowPricing(IWithdrawalExecutor.Flow.UnprocessedDepositRefund, p.refund);
    manager.setProverClaimSubsidy(p.subsidyPerProverClaim);
    if (p.plainWithdrawalExecutor != address(0)) {
      manager.setExecutorAllowed(p.plainWithdrawalExecutor, true);
    }

    if (p.postDeployOwner != deployer) {
      Ownable(address(manager)).transferOwnership(p.postDeployOwner);
    }

    vm.stopBroadcast();

    console.log("WithdrawalSubsidyManager ", address(manager));
    console.log("  portal                           ", p.portal);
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
    p.priceFeed = vm.envAddress("OXIDE_PRICE_FEED");
    p.plainWithdrawalExecutor = vm.envOr("OXIDE_PLAIN_WITHDRAWAL_EXECUTOR", address(0));

    p.withdrawal = WithdrawalSubsidyManager.FlowPricing({
      startPriceWei: vm.envOr("OXIDE_WITHDRAWAL_SUBSIDY_START_PRICE_WEI", uint256(0)),
      modeledGas: vm.envOr("OXIDE_WITHDRAWAL_MODELED_GAS", DEFAULT_WITHDRAWAL_MODELED_GAS),
      maxSubsidy: vm.envOr("OXIDE_MAX_SUBSIDY_PER_WITHDRAWAL", uint256(0))
    });
    p.refund = WithdrawalSubsidyManager.FlowPricing({
      startPriceWei: vm.envOr("OXIDE_REFUND_SUBSIDY_START_PRICE_WEI", uint256(0)),
      modeledGas: vm.envOr("OXIDE_REFUND_MODELED_GAS", DEFAULT_REFUND_MODELED_GAS),
      maxSubsidy: vm.envOr("OXIDE_MAX_SUBSIDY_PER_REFUND", uint256(0))
    });
    p.subsidyPerProverClaim = vm.envOr("OXIDE_SUBSIDY_PER_PROVER_CLAIM", uint256(0));
  }
}
