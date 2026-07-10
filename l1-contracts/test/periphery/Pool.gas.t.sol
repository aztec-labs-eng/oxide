// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {GasModelBase} from "@test/GasModelBase.t.sol";

/// @notice The Pool slice of the Oxide gas model: the Pool's own per-batch base and per-item loop
///         overhead (subsidy query, context match, reward accumulation, calldata decode, and the CALL
///         overheads into the Portal / subsidy manager), per rail × strict/skip entrypoint, plus the
///         batch-call calldata framing. Emits the `pool_gas_model.json` config. The full measurement
///         lives in `GasModelBase`; this contract runs it and reports the Pool fields.
contract PoolGasTest is GasModelBase {
  function test_MeasurePoolGasModel() external givenPortalIsInitialized givenTeeIsRegistered("pool-gas") {
    _measureAll();
    _reportPool();
    _assertPool();
  }

  /// @notice The model reuses `pathStepGas` (measured on the processor's in-Portal Outbox walk) for the
  ///         prover's Pool-side Outbox walk in `ProverClaimLib.verify`. Both are one `sha256ToField`
  ///         Merkle step over an Outbox sibling, so the per-level gas must match — confirm it here.
  function test_ProverPathStepMatchesProcessorPathStep()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("pool-gas-ps")
  {
    _deployWithdrawalSubsidyManager();

    // Processor: marginal `processWithdrawal` exec per Outbox level (single op → sparse paths, warm first).
    _measureWithdrawalOpAtDepth(700, DEPTH);
    uint256 procStep = (_measureWithdrawalOpAtDepth(701, 11) - _measureWithdrawalOpAtDepth(702, 3)) / (11 - 3);

    // Prover: marginal single-claim exec per Outbox level (Pool-side ProverClaimLib walk, warm first).
    // Depths must stay >= EPOCH_OUT_HASH_TREE_HEIGHT (5): `verify` computes `path.length - 5`.
    _measureProverStrictFpmAtDepth(_freshEpoch(), 1, DEPTH_PC);
    uint256 proverHi = _measureProverStrictFpmAtDepth(_freshEpoch(), 1, 11);
    uint256 proverLo = _measureProverStrictFpmAtDepth(_freshEpoch(), 1, 6);
    uint256 proverStep = (proverHi - proverLo) / (11 - 6);

    console2.log(string.concat("processor pathStepGas ", vm.toString(procStep)));
    console2.log(string.concat("prover pathStepGas    ", vm.toString(proverStep)));
    assertApproxEqAbs(proverStep, procStep, 50, "prover Outbox path-step != processor path-step");
  }

  function _reportPool() internal view {
    console2.log("=== Pool gas / calldata model ===");
    console2.log(
      string.concat("GASJSON poolProcessorStrictBatchBaseGas ", vm.toString(poolProcessorStrictBatchBaseGas))
    );
    console2.log(string.concat("GASJSON poolProcessorSkipBatchBaseGas ", vm.toString(poolProcessorSkipBatchBaseGas)));
    console2.log(string.concat("GASJSON poolProverStrictBatchBaseGas ", vm.toString(poolProverStrictBatchBaseGas)));
    console2.log(string.concat("GASJSON poolProverSkipBatchBaseGas ", vm.toString(poolProverSkipBatchBaseGas)));
    console2.log(string.concat("GASJSON poolProcessorStrictPerItemGas ", vm.toString(poolProcessorStrictPerItemGas)));
    console2.log(string.concat("GASJSON poolProcessorSkipPerItemGas ", vm.toString(poolProcessorSkipPerItemGas)));
    console2.log(string.concat("GASJSON poolProverStrictPerItemGas ", vm.toString(poolProverStrictPerItemGas)));
    console2.log(string.concat("GASJSON poolProverSkipPerItemGas ", vm.toString(poolProverSkipPerItemGas)));

    console2.log(
      string.concat("GASJSON processorStrictBatchBaseCalldataGas ", vm.toString(processorStrictBatchBaseCalldataGas))
    );
    console2.log(string.concat("GASJSON proverBatchBaseCalldataGas ", vm.toString(proverBatchBaseCalldataGas)));
    console2.log(string.concat("GASJSON perWithdrawalCalldataGas ", vm.toString(perWithdrawalCalldataGas)));
    console2.log(string.concat("GASJSON perProverClaimCalldataGas ", vm.toString(perProverClaimCalldataGas)));
  }

  function _assertPool() internal view {
    assertGt(poolProcessorStrictBatchBaseGas, 0, "poolProcessorStrictBatchBaseGas");
    assertGt(poolProcessorSkipBatchBaseGas, 0, "poolProcessorSkipBatchBaseGas");
    assertGt(poolProverStrictBatchBaseGas, 0, "poolProverStrictBatchBaseGas");
    assertGt(poolProverSkipBatchBaseGas, 0, "poolProverSkipBatchBaseGas");
    assertGt(poolProcessorStrictPerItemGas, 0, "poolProcessorStrictPerItemGas");
    assertGt(poolProcessorSkipPerItemGas, 0, "poolProcessorSkipPerItemGas");
    assertGt(poolProverStrictPerItemGas, 0, "poolProverStrictPerItemGas");
    assertGt(poolProverSkipPerItemGas, 0, "poolProverSkipPerItemGas");

    assertGt(processorStrictBatchBaseCalldataGas, 0, "processorStrictBatchBaseCalldataGas");
    assertGt(proverBatchBaseCalldataGas, 0, "proverBatchBaseCalldataGas");
    assertGt(perWithdrawalCalldataGas, 0, "perWithdrawalCalldataGas");
    assertGt(perProverClaimCalldataGas, 0, "perProverClaimCalldataGas");

    // The prover rail runs claim verification in the Pool, so its per-item cost exceeds the processor's.
    assertGt(poolProverStrictPerItemGas, poolProcessorStrictPerItemGas, "poolProver per-item > poolProcessor per-item");
  }
}
