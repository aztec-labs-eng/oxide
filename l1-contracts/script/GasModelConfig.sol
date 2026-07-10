// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {stdJson} from "forge-std/StdJson.sol";

import {OxideExitFixedProfitSubsidyManager} from "@periphery/OxideExitFixedProfitSubsidyManager.sol";

/// @notice Reads the on-chain `OxideExitFixedProfitSubsidyManager` gas model from the committed simplified
///         config (`config/oxide_subsidy_gas_model.json`). Every figure is already folded — Pool + Portal +
///         manager summed, calldata / path steps / frozen-note count / premiums baked in — by
///         `script/fold_gas_model.mjs`, so this library only reads. Shared by the deploy script and the
///         gas-composition test so both build the model from the file identically.
library GasModelConfig {
  using stdJson for string;

  /// @dev Default committed simplified-config path.
  string internal constant GAS_MODEL_PATH = "config/oxide_subsidy_gas_model.json";

  function gasModel(string memory _cfg) internal pure returns (OxideExitFixedProfitSubsidyManager.GasModel memory) {
    return OxideExitFixedProfitSubsidyManager.GasModel({
      processor: OxideExitFixedProfitSubsidyManager.RailGasModel({
        batchBaseGas: _cfg.readUint(".processorBatchBaseGas"), perItemGas: _cfg.readUint(".processorPerItemGas")
      }),
      prover: OxideExitFixedProfitSubsidyManager.RailGasModel({
        batchBaseGas: _cfg.readUint(".proverBatchBaseGas"), perItemGas: _cfg.readUint(".proverPerItemGas")
      })
    });
  }

  /// @dev Folded per-selector operation gas from the config's `opGas_<suffix>` key.
  function operationGasModel(string memory _cfg, string memory _suffix) internal pure returns (uint256) {
    return _cfg.readUint(string.concat(".opGas_", _suffix));
  }

  /// @dev Per-selector subsidy economics — governance choices the caller supplies, not measured.
  function operationConfig(uint256 _fixedProfit, uint256 _maxSubsidy)
    internal
    pure
    returns (OxideExitFixedProfitSubsidyManager.OperationConfig memory)
  {
    return OxideExitFixedProfitSubsidyManager.OperationConfig({
      fixedProfitToken: _fixedProfit, maxSubsidyToken: _maxSubsidy
    });
  }
}
