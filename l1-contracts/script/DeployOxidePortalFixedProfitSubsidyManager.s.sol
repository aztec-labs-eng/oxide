// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {Ownable} from "@oz/access/Ownable.sol";
import {OxidePortalFixedProfitSubsidyManager} from "@periphery/OxidePortalFixedProfitSubsidyManager.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {GasModelConfig} from "./GasModelConfig.sol";

/**
 * @title DeployOxidePortalFixedProfitSubsidyManager
 * @notice Deploy a `OxidePortalFixedProfitSubsidyManager` for a portal and load its config from two
 *         sources: the measured gas / calldata model comes from the three committed slices under
 *         `config/`. The business params (owner, per-op profit target + subsidy cap, gas-price
 *         ceiling, token/ETH rate) come from env, since they are governance choices the measurement
 *         can't produce.
 *
 * @dev Regenerate the model files after any change that moves gas:
 *        ./bootstrap.sh gas-model   # writes all three config/*_gas_model.json
 *
 *      Deploy:
 *        OXIDE_OWNER=0x.. OXIDE_PORTAL=0x.. \
 *        OXIDE_PROCESSOR_FIXED_PROFIT=.. OXIDE_PROCESSOR_MAX_SUBSIDY=.. \
 *        OXIDE_PROVER_FIXED_PROFIT=.. OXIDE_PROVER_MAX_SUBSIDY=.. \
 *        OXIDE_GAS_PRICE_CEILING_WEI=.. OXIDE_MAX_PRIORITY_FEE_WEI=.. OXIDE_TOKEN_WEI_PER_ETH=.. \
 *        forge script
 * script/DeployOxidePortalFixedProfitSubsidyManager.s.sol:DeployOxidePortalFixedProfitSubsidyManager \
 *          --rpc-url "$L1_RPC_URL" --account oxide-deployer --broadcast
 */
contract DeployOxidePortalFixedProfitSubsidyManager is Script {
  struct BusinessParams {
    address owner;
    address portal;
    uint256 processorFixedProfit;
    uint256 processorMaxSubsidy;
    uint256 proverFixedProfit;
    uint256 proverMaxSubsidy;
    uint256 gasPriceCeilingWei;
    uint256 maxPriorityFeeWei;
    uint256 tokenWeiPerEth;
  }

  /// @dev The five processor operation selectors the manager prices, with the suffix each uses in
  ///      the model file's `baseGas_<suffix>` / `baseCalldataGas_<suffix>` keys.
  function _processorSelectors() internal pure returns (bytes4[5] memory sels, string[5] memory suffixes) {
    sels = [
      IOxidePortal.withdraw.selector,
      IOxidePortal.refundWithdrawal.selector,
      IOxidePortal.refundFrozenNotes.selector,
      IOxidePortal.refundFrozenDeposit.selector,
      IOxidePortal.refundUnprocessedDeposit.selector
    ];
    suffixes = ["withdraw", "refundWithdrawal", "refundFrozenNotes", "refundFrozenDeposit", "refundUnprocessedDeposit"];
  }

  /// @dev The two selectors that generate a prover claim, with their model-file key suffixes.
  function _proverSelectors() internal pure returns (bytes4[2] memory sels, string[2] memory suffixes) {
    sels = [IOxidePortal.withdraw.selector, IOxidePortal.refundWithdrawal.selector];
    suffixes = ["proverWithdraw", "proverRefundWithdrawal"];
  }

  function run() external returns (OxidePortalFixedProfitSubsidyManager manager) {
    string memory pool = vm.readFile(vm.envOr("OXIDE_POOL_GAS_CONFIG", string("config/pool_gas_model.json")));
    string memory portal =
      vm.readFile(vm.envOr("OXIDE_PORTAL_GAS_CONFIG", string("config/oxide_portal_gas_model.json")));
    string memory sm = vm.readFile(vm.envOr("OXIDE_FIXED_PROFIT_CONFIG", string("config/fixed_profit_gas_model.json")));

    vm.startBroadcast();

    address deployer = msg.sender;
    BusinessParams memory p = _readBusinessParams(deployer);

    manager = new OxidePortalFixedProfitSubsidyManager(deployer, p.portal);
    manager.setGasModel(GasModelConfig.gasModel(pool, portal, sm));
    manager.setCalldataGasModel(GasModelConfig.calldataGasModel(pool, portal));
    manager.setGasPriceCeilingWei(p.gasPriceCeilingWei);
    manager.setMaxPriorityFeeWei(p.maxPriorityFeeWei);
    manager.setTokenWeiPerEth(p.tokenWeiPerEth);

    (bytes4[5] memory procSels, string[5] memory procSuffixes) = _processorSelectors();
    for (uint256 i = 0; i < procSels.length; i++) {
      manager.setProcessorGasModel(procSels[i], GasModelConfig.operationGasModel(portal, procSuffixes[i]));
      manager.setProcessorConfig(
        procSels[i], GasModelConfig.operationConfig(p.processorFixedProfit, p.processorMaxSubsidy)
      );
    }

    (bytes4[2] memory provSels, string[2] memory provSuffixes) = _proverSelectors();
    for (uint256 i = 0; i < provSels.length; i++) {
      manager.setProverGasModel(provSels[i], GasModelConfig.operationGasModel(portal, provSuffixes[i]));
      manager.setProverConfig(provSels[i], GasModelConfig.operationConfig(p.proverFixedProfit, p.proverMaxSubsidy));
    }

    if (p.owner != deployer) {
      Ownable(address(manager)).transferOwnership(p.owner);
    }

    vm.stopBroadcast();

    console.log("OxidePortalFixedProfitSubsidyManager ", address(manager));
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
    string memory json = vm.serializeAddress(obj, "subsidyManager", _manager);
    vm.writeJson(json, manifestPath);
  }

  function _readBusinessParams(address _deployer) internal view returns (BusinessParams memory p) {
    p.owner = vm.envOr("OXIDE_OWNER", _deployer);
    p.portal = vm.envAddress("OXIDE_PORTAL");
    p.processorFixedProfit = vm.envOr("OXIDE_PROCESSOR_FIXED_PROFIT", uint256(0));
    p.processorMaxSubsidy = vm.envOr("OXIDE_PROCESSOR_MAX_SUBSIDY", uint256(0));
    p.proverFixedProfit = vm.envOr("OXIDE_PROVER_FIXED_PROFIT", uint256(0));
    p.proverMaxSubsidy = vm.envOr("OXIDE_PROVER_MAX_SUBSIDY", uint256(0));
    p.gasPriceCeilingWei = vm.envOr("OXIDE_GAS_PRICE_CEILING_WEI", uint256(10 gwei));
    p.maxPriorityFeeWei = vm.envOr("OXIDE_MAX_PRIORITY_FEE_WEI", uint256(2 gwei));
    p.tokenWeiPerEth = vm.envOr("OXIDE_TOKEN_WEI_PER_ETH", uint256(3000e18));
  }
}
