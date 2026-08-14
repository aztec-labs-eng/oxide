// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";

import {Ownable} from "@oz/access/Ownable.sol";
import {WithdrawalSubsidyManager} from "@periphery/WithdrawalSubsidyManager.sol";
import {AggregatorV3Interface} from "@periphery/interfaces/AggregatorV3Interface.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {GasModelConfig} from "./GasModelConfig.sol";

/**
 * @title DeployWithdrawalSubsidyManager
 * @notice Deploy a `WithdrawalSubsidyManager` for a portal and load its config from two
 *         sources: the measured gas model comes from the committed simplified config
 *         `config/oxide_subsidy_gas_model.json`. The business params (post-deploy owner, per-op profit target +
 *         subsidy cap, gas-price ceiling) come from env, since they are governance choices the
 *         measurement can't produce. The ETH→token rate is priced live from the Chainlink ETH/USD
 *         feed at `OXIDE_PRICE_FEED`.
 *
 *         The manager is deployed owned by the deployer so the config calls pass, then moved to
 *         `OXIDE_POST_DEPLOY_OWNER` (falling back to `OXIDE_OWNER`, then the deployer).
 *
 * @dev Regenerate the model file after any change that moves gas:
 *        ./bootstrap.sh gas-model   # measures to generated/, folds to config/oxide_subsidy_gas_model.json
 *
 *      Deploy:
 *        OXIDE_POST_DEPLOY_OWNER=0x.. OXIDE_PORTAL=0x.. OXIDE_PRICE_FEED=0x.. \
 *        OXIDE_PROCESSOR_FIXED_PROFIT=.. OXIDE_PROCESSOR_MAX_SUBSIDY=.. \
 *        OXIDE_PROVER_FIXED_PROFIT=.. OXIDE_PROVER_MAX_SUBSIDY=.. \
 *        OXIDE_GAS_PRICE_CEILING_WEI=.. OXIDE_MAX_PRIORITY_FEE_WEI=.. \
 *        forge script
 *
 *      Per-selector overrides: OXIDE_FIXED_PROFIT_<suffix> / OXIDE_MAX_SUBSIDY_<suffix> / OXIDE_MIN_TIP_<suffix>
 *      (the model-file suffixes, e.g. OXIDE_MAX_SUBSIDY_refundFrozenNotes) override the rail-wide values for
 *      one selector. The min tip defaults to the selector's resolved fixed profit — the farm-safe floor.
 * script/DeployWithdrawalSubsidyManager.s.sol:DeployWithdrawalSubsidyManager \
 *          --rpc-url "$L1_RPC_URL" --account oxide-deployer --broadcast
 */
contract DeployWithdrawalSubsidyManager is Script {
  struct BusinessParams {
    address postDeployOwner;
    address portal;
    uint256 processorFixedProfit;
    uint256 processorMaxSubsidy;
    uint256 proverFixedProfit;
    uint256 proverMaxSubsidy;
    uint256 gasPriceCeilingWei;
    uint256 maxPriorityFeeWei;
    address priceFeed;
  }

  /// @dev The four processor operation selectors the manager prices, with the suffix each uses in
  ///      the model file's `opGas_<suffix>` key.
  function _processorSelectors() internal pure returns (bytes4[4] memory sels, string[4] memory suffixes) {
    sels = [
      IOxidePortal.withdraw.selector,
      IOxidePortal.refundFrozenNotes.selector,
      IOxidePortal.refundFrozenDeposit.selector,
      IOxidePortal.refundUnprocessedDeposit.selector
    ];
    suffixes = ["withdraw", "refundFrozenNotes", "refundFrozenDeposit", "refundUnprocessedDeposit"];
  }

  /// @dev The single selector that generates a prover claim, with its model-file key suffix.
  function _proverSelectors() internal pure returns (bytes4[1] memory sels, string[1] memory suffixes) {
    sels = [IOxidePortal.withdraw.selector];
    suffixes = ["proverWithdraw"];
  }

  function run() external returns (WithdrawalSubsidyManager manager) {
    string memory cfg = vm.readFile(vm.envOr("OXIDE_SUBSIDY_GAS_CONFIG", string(GasModelConfig.GAS_MODEL_PATH)));

    vm.startBroadcast();

    address deployer = msg.sender;
    BusinessParams memory p = _readBusinessParams(deployer);

    manager = new WithdrawalSubsidyManager(deployer, p.portal, AggregatorV3Interface(p.priceFeed));
    manager.setGasModels(_buildGasModels(cfg));
    manager.setPricing(_buildPricing(p));

    // Config first: the setters above are owner-only, so the manager can only move after it is configured.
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

  /// @dev Assemble the folded gas model (per-rail + per-selector) from the committed simplified config.
  function _buildGasModels(string memory _cfg) internal pure returns (WithdrawalSubsidyManager.GasModels memory) {
    (bytes4[4] memory procSels, string[4] memory procSuffixes) = _processorSelectors();
    WithdrawalSubsidyManager.SelectorGasModel[] memory proc =
      new WithdrawalSubsidyManager.SelectorGasModel[](procSels.length);
    for (uint256 i = 0; i < procSels.length; i++) {
      proc[i] =
        WithdrawalSubsidyManager.SelectorGasModel(procSels[i], GasModelConfig.operationGasModel(_cfg, procSuffixes[i]));
    }
    (bytes4[1] memory provSels, string[1] memory provSuffixes) = _proverSelectors();
    WithdrawalSubsidyManager.SelectorGasModel[] memory prov =
      new WithdrawalSubsidyManager.SelectorGasModel[](provSels.length);
    for (uint256 i = 0; i < provSels.length; i++) {
      prov[i] =
        WithdrawalSubsidyManager.SelectorGasModel(provSels[i], GasModelConfig.operationGasModel(_cfg, provSuffixes[i]));
    }
    return WithdrawalSubsidyManager.GasModels({gasModel: GasModelConfig.gasModel(_cfg), processor: proc, prover: prov});
  }

  /// @dev Assemble the pricing / economics: gas-to-token knobs (from env) plus per-selector profit config,
  ///      rail-wide values overridable per selector via OXIDE_FIXED_PROFIT_<suffix> / OXIDE_MAX_SUBSIDY_<suffix>.
  function _buildPricing(BusinessParams memory _p) internal view returns (WithdrawalSubsidyManager.Pricing memory) {
    (bytes4[4] memory procSels, string[4] memory procSuffixes) = _processorSelectors();
    WithdrawalSubsidyManager.SelectorConfig[] memory proc =
      new WithdrawalSubsidyManager.SelectorConfig[](procSels.length);
    for (uint256 i = 0; i < procSels.length; i++) {
      proc[i] = WithdrawalSubsidyManager.SelectorConfig(
        procSels[i], _opConfig(procSuffixes[i], _p.processorFixedProfit, _p.processorMaxSubsidy)
      );
    }
    (bytes4[1] memory provSels, string[1] memory provSuffixes) = _proverSelectors();
    WithdrawalSubsidyManager.SelectorConfig[] memory prov =
      new WithdrawalSubsidyManager.SelectorConfig[](provSels.length);
    for (uint256 i = 0; i < provSels.length; i++) {
      prov[i] = WithdrawalSubsidyManager.SelectorConfig(
        provSels[i], _opConfig(provSuffixes[i], _p.proverFixedProfit, _p.proverMaxSubsidy)
      );
    }
    return WithdrawalSubsidyManager.Pricing({
      gasPriceCeilingWei: _p.gasPriceCeilingWei, maxPriorityFeeWei: _p.maxPriorityFeeWei, processor: proc, prover: prov
    });
  }

  function _opConfig(string memory _suffix, uint256 _defaultProfit, uint256 _defaultMax)
    internal
    view
    returns (WithdrawalSubsidyManager.OperationConfig memory)
  {
    uint256 profit = vm.envOr(string.concat("OXIDE_FIXED_PROFIT_", _suffix), _defaultProfit);
    return WithdrawalSubsidyManager.OperationConfig({
      fixedProfitToken: profit,
      maxSubsidyToken: vm.envOr(string.concat("OXIDE_MAX_SUBSIDY_", _suffix), _defaultMax),
      minTipToken: vm.envOr(string.concat("OXIDE_MIN_TIP_", _suffix), profit)
    });
  }

  function _readBusinessParams(address _deployer) internal view returns (BusinessParams memory p) {
    // Account the manager moves to once this script loads its config: the long-term owner, which can retune the gas
    // models and pricing and defund the manager. `OXIDE_OWNER` is the fallback, and the deployer the last resort —
    // with neither var set the manager stays where the deploy left it.
    p.postDeployOwner = vm.envOr("OXIDE_POST_DEPLOY_OWNER", vm.envOr("OXIDE_OWNER", _deployer));
    p.portal = vm.envAddress("OXIDE_PORTAL");
    p.processorFixedProfit = vm.envOr("OXIDE_PROCESSOR_FIXED_PROFIT", uint256(0));
    p.processorMaxSubsidy = vm.envOr("OXIDE_PROCESSOR_MAX_SUBSIDY", uint256(0));
    p.proverFixedProfit = vm.envOr("OXIDE_PROVER_FIXED_PROFIT", uint256(0));
    p.proverMaxSubsidy = vm.envOr("OXIDE_PROVER_MAX_SUBSIDY", uint256(0));
    p.gasPriceCeilingWei = vm.envOr("OXIDE_GAS_PRICE_CEILING_WEI", uint256(10 gwei));
    p.maxPriorityFeeWei = vm.envOr("OXIDE_MAX_PRIORITY_FEE_WEI", uint256(2 gwei));
    p.priceFeed = vm.envAddress("OXIDE_PRICE_FEED");
  }
}
