// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {stdJson} from "forge-std/StdJson.sol";

import {OxidePortalFixedProfitSubsidyManager} from "@periphery/OxidePortalFixedProfitSubsidyManager.sol";

/// @notice Assembles the on-chain `OxidePortalFixedProfitSubsidyManager` gas / calldata model from the three
///         committed config slices (`config/{pool,oxide_portal,fixed_profit}_gas_model.json`). The batch-base
///         and per-item fields the manager consumes are the Pool + subsidy-manager sums; the per-selector,
///         path-step, and premium fields come from the Portal / subsidy-manager slices. Shared by the deploy
///         script and the gas-composition tests so both build the model from the files identically.
library GasModelConfig {
  using stdJson for string;

  /// @dev Default committed slice paths.
  string internal constant POOL_PATH = "config/pool_gas_model.json";
  string internal constant PORTAL_PATH = "config/oxide_portal_gas_model.json";
  string internal constant FIXED_PROFIT_PATH = "config/fixed_profit_gas_model.json";

  function gasModel(string memory _pool, string memory _portal, string memory _sm)
    internal
    pure
    returns (OxidePortalFixedProfitSubsidyManager.GasModel memory)
  {
    return OxidePortalFixedProfitSubsidyManager.GasModel({
      processorStrictBatchBaseGas: _pool.readUint(".poolProcessorStrictBatchBaseGas")
        + _sm.readUint(".subsidyManagerProcessorStrictBatchBaseGas"),
      processorSkipBatchBaseGas: _pool.readUint(".poolProcessorSkipBatchBaseGas")
        + _sm.readUint(".subsidyManagerProcessorSkipBatchBaseGas"),
      proverStrictBatchBaseGas: _pool.readUint(".poolProverStrictBatchBaseGas")
        + _sm.readUint(".subsidyManagerProverStrictBatchBaseGas"),
      processorStrictPerItemGas: _pool.readUint(".poolProcessorStrictPerItemGas")
        + _sm.readUint(".subsidyManagerProcessorStrictPerItemGas"),
      processorSkipPerItemGas: _pool.readUint(".poolProcessorSkipPerItemGas")
        + _sm.readUint(".subsidyManagerProcessorSkipPerItemGas"),
      proverStrictPerItemGas: _pool.readUint(".poolProverStrictPerItemGas")
        + _sm.readUint(".subsidyManagerProverStrictPerItemGas"),
      pathStepGas: _portal.readUint(".pathStepGas"),
      zeroBalanceRecipientGasPremium: _sm.readUint(".zeroBalanceRecipientGasPremium"),
      perFrozenNoteGas: _portal.readUint(".perFrozenNoteGas"),
      releaseTipGas: _portal.readUint(".releaseTipGas"),
      proverReleaseTipGasPremium: _portal.readUint(".proverReleaseTipGasPremium"),
      outboxConsumeGasPremium: _portal.readUint(".outboxConsumeGasPremium"),
      processorColdStartGasPremium: _sm.readUint(".processorColdStartGasPremium"),
      proverColdStartGasPremium: _sm.readUint(".proverColdStartGasPremium")
    });
  }

  function calldataGasModel(string memory _pool, string memory _portal)
    internal
    pure
    returns (OxidePortalFixedProfitSubsidyManager.CalldataGasModel memory)
  {
    return OxidePortalFixedProfitSubsidyManager.CalldataGasModel({
      processorBatchBaseCalldataGas: _pool.readUint(".processorStrictBatchBaseCalldataGas"),
      proverBatchBaseCalldataGas: _pool.readUint(".proverBatchBaseCalldataGas"),
      perWithdrawalCalldataGas: _pool.readUint(".perWithdrawalCalldataGas"),
      perProverClaimCalldataGas: _pool.readUint(".perProverClaimCalldataGas"),
      perPathStepCalldataGas: _portal.readUint(".perPathStepCalldataGas"),
      perFrozenNoteCalldataGas: _portal.readUint(".perFrozenNoteCalldataGas")
    });
  }

  /// @dev Per-selector operation gas from the Portal slice's `baseGas_<suffix>` / `baseCalldataGas_<suffix>` keys.
  function operationGasModel(string memory _portal, string memory _suffix)
    internal
    pure
    returns (OxidePortalFixedProfitSubsidyManager.OperationGasModel memory)
  {
    return OxidePortalFixedProfitSubsidyManager.OperationGasModel({
      baseGas: _portal.readUint(string.concat(".baseGas_", _suffix)),
      baseCalldataGas: _portal.readUint(string.concat(".baseCalldataGas_", _suffix))
    });
  }

  /// @dev Per-selector subsidy economics — governance choices the caller supplies, not measured.
  function operationConfig(uint256 _fixedProfit, uint256 _maxSubsidy)
    internal
    pure
    returns (OxidePortalFixedProfitSubsidyManager.OperationConfig memory)
  {
    return OxidePortalFixedProfitSubsidyManager.OperationConfig({
      fixedProfitToken: _fixedProfit, maxSubsidyToken: _maxSubsidy
    });
  }
}
