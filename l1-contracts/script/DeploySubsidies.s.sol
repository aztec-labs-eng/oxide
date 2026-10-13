// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {OxideScript} from "./OxideScript.sol";
import {console} from "forge-std/console.sol";

import {Ownable} from "@oz/access/Ownable.sol";
import {PlainWithdrawalSubsidy} from "@periphery/PlainWithdrawalSubsidy.sol";
import {ProverSubsidy} from "@periphery/ProverSubsidy.sol";
import {PlainWithdrawalExecutor} from "@periphery/PlainWithdrawalExecutor.sol";
import {IExecutor} from "@core/interfaces/IExecutor.sol";

contract DeploySubsidies is OxideScript {
  struct BusinessParams {
    address postDeployOwner;
    address portal;
    address plainWithdrawalExecutor;
    PlainWithdrawalSubsidy.FlowPricing withdrawal;
    PlainWithdrawalSubsidy.FlowPricing refund;
    uint256 subsidyPerProverClaim;
  }

  function run() external returns (PlainWithdrawalSubsidy plainWithdrawalSubsidy, ProverSubsidy proverSubsidy) {
    vm.startBroadcast();

    address deployer = msg.sender;
    BusinessParams memory p = _readBusinessParams(deployer);

    plainWithdrawalSubsidy = PlainWithdrawalExecutor(p.plainWithdrawalExecutor).SUBSIDY();
    plainWithdrawalSubsidy.setFlowPricing(IExecutor.Flow.Withdrawal, p.withdrawal);
    plainWithdrawalSubsidy.setFlowPricing(IExecutor.Flow.FrozenNotesRefund, p.refund);
    plainWithdrawalSubsidy.setFlowPricing(IExecutor.Flow.FrozenDepositRefund, p.refund);
    plainWithdrawalSubsidy.setFlowPricing(IExecutor.Flow.UnprocessedDepositRefund, p.refund);

    proverSubsidy = new ProverSubsidy(deployer, p.portal);
    proverSubsidy.setSubsidy(p.subsidyPerProverClaim);

    if (p.postDeployOwner != deployer) {
      Ownable(address(plainWithdrawalSubsidy)).transferOwnership(p.postDeployOwner);
      Ownable(address(proverSubsidy)).transferOwnership(p.postDeployOwner);
    }

    vm.stopBroadcast();

    console.log("PlainWithdrawalSubsidy ", address(plainWithdrawalSubsidy));
    console.log("ProverSubsidy     ", address(proverSubsidy));
    console.log("  portal                           ", p.portal);
    console.log("  owner                            ", p.postDeployOwner);
    console.log("  executor                         ", p.plainWithdrawalExecutor);

    _writeManifest(address(plainWithdrawalSubsidy), address(proverSubsidy));
  }

  function _writeManifest(address _withdrawalSubsidy, address _proverSubsidy) internal {
    string memory manifestPath = _envOr("OXIDE_SUBSIDIES_MANIFEST_PATH", string("out/oxide-subsidies-manifest.json"));
    string memory obj = "oxideSubsidiesManifest";
    vm.serializeAddress(obj, "withdrawalSubsidy", _withdrawalSubsidy);
    string memory json = vm.serializeAddress(obj, "proverSubsidy", _proverSubsidy);
    vm.writeJson(json, manifestPath);
  }

  function _readBusinessParams(address _deployer) internal view returns (BusinessParams memory p) {
    p.postDeployOwner = _envOr("OXIDE_POST_DEPLOY_OWNER", _envOr("OXIDE_OWNER", _deployer));
    p.portal = _envAddress("OXIDE_PORTAL");
    p.plainWithdrawalExecutor = _envAddress("OXIDE_PLAIN_WITHDRAWAL_EXECUTOR");

    p.withdrawal = PlainWithdrawalSubsidy.FlowPricing({
      startPriceWei: _envOr("OXIDE_WITHDRAWAL_SUBSIDY_START_PRICE_WEI", uint256(0)),
      maxSubsidy: _envOr("OXIDE_MAX_SUBSIDY_PER_WITHDRAWAL", uint256(0))
    });
    p.refund = PlainWithdrawalSubsidy.FlowPricing({
      startPriceWei: _envOr("OXIDE_REFUND_SUBSIDY_START_PRICE_WEI", uint256(0)),
      maxSubsidy: _envOr("OXIDE_MAX_SUBSIDY_PER_REFUND", uint256(0))
    });
    p.subsidyPerProverClaim = _envOr("OXIDE_SUBSIDY_PER_PROVER_CLAIM", uint256(0));
  }
}
