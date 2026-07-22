// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {GasModelBase} from "@test/GasModelBase.t.sol";

/// @notice The subsidy-manager slice of the Oxide gas model: the `WithdrawalSubsidyManager`'s
///         own quote gas (per rail × strict/skip batch base + per-op), the once-per-batch subsidy
///         `release`, and the heavier per-context quote branches for refund selectors. Emits the
///         `withdrawal_subsidy_gas_model.json` config. The full measurement lives in `GasModelBase`; this
///         contract runs it and reports + asserts only the subsidy-manager fields.
contract WithdrawalSubsidyManagerGasTest is GasModelBase {
  function test_MeasureSubsidyManagerGasModel()
    external
    givenPortalIsInitialized
    givenTeeIsRegistered("tee-fp-sm-gas")
  {
    _measureAll();
    _reportSubsidyManager();
    _assertSubsidyManager();
  }

  function _reportSubsidyManager() internal view {
    console2.log("=== WithdrawalSubsidyManager gas model ===");
    console2.log(
      string.concat(
        "GASJSON subsidyManagerProcessorStrictBatchBaseGas ", vm.toString(subsidyManagerProcessorStrictBatchBaseGas)
      )
    );
    console2.log(
      string.concat(
        "GASJSON subsidyManagerProcessorSkipBatchBaseGas ", vm.toString(subsidyManagerProcessorSkipBatchBaseGas)
      )
    );
    console2.log(
      string.concat(
        "GASJSON subsidyManagerProverStrictBatchBaseGas ", vm.toString(subsidyManagerProverStrictBatchBaseGas)
      )
    );
    console2.log(
      string.concat(
        "GASJSON subsidyManagerProcessorStrictPerItemGas ", vm.toString(subsidyManagerProcessorStrictPerItemGas)
      )
    );
    console2.log(
      string.concat(
        "GASJSON subsidyManagerProcessorSkipPerItemGas ", vm.toString(subsidyManagerProcessorSkipPerItemGas)
      )
    );
    console2.log(
      string.concat("GASJSON subsidyManagerProverStrictPerItemGas ", vm.toString(subsidyManagerProverStrictPerItemGas))
    );
    console2.log(string.concat("GASJSON releaseSubsidyGas ", vm.toString(releaseSubsidyGas)));
    console2.log(string.concat("GASJSON zeroBalanceRecipientGasPremium ", vm.toString(zeroBalanceRecipientGasPremium)));
    console2.log(string.concat("GASJSON processorColdStartGasPremium ", vm.toString(processorColdStartGasPremium)));
    console2.log(string.concat("GASJSON proverColdStartGasPremium ", vm.toString(proverColdStartGasPremium)));
  }

  function _assertSubsidyManager() internal view {
    assertGt(subsidyManagerProcessorStrictBatchBaseGas, 0, "subsidyManagerProcessorStrictBatchBaseGas");
    assertGt(subsidyManagerProcessorSkipBatchBaseGas, 0, "subsidyManagerProcessorSkipBatchBaseGas");
    assertGt(subsidyManagerProverStrictBatchBaseGas, 0, "subsidyManagerProverStrictBatchBaseGas");
    assertGt(subsidyManagerProcessorStrictPerItemGas, 0, "subsidyManagerProcessorStrictPerItemGas");
    assertGt(subsidyManagerProcessorSkipPerItemGas, 0, "subsidyManagerProcessorSkipPerItemGas");
    assertGt(subsidyManagerProverStrictPerItemGas, 0, "subsidyManagerProverStrictPerItemGas");
    assertGt(releaseSubsidyGas, 0, "releaseSubsidyGas");
    assertGt(zeroBalanceRecipientGasPremium, 0, "zeroBalanceRecipientGasPremium");
    assertGt(processorColdStartGasPremium, 0, "processorColdStartGasPremium");
    assertGt(proverColdStartGasPremium, 0, "proverColdStartGasPremium");
    // Both rails resolve the withdrawal anchor with the same `archiveAt` + `getProvenCheckpointNumber` reads and
    // cool the same shared account set, so their once-per-batch cold-start premiums match.
    assertEq(processorColdStartGasPremium, proverColdStartGasPremium, "processor cold-start == prover cold-start");

    // The batch-base and per-item sums the on-chain manager consumes decompose exactly into their Pool
    // and subsidy-manager parts, for both rails and both entrypoints (verified here since this test holds
    // all three slices).
    assertEq(
      processorStrictBatchBaseGas,
      poolProcessorStrictBatchBaseGas + subsidyManagerProcessorStrictBatchBaseGas,
      "processorStrictBatchBaseGas split"
    );
    assertEq(
      processorSkipBatchBaseGas,
      poolProcessorSkipBatchBaseGas + subsidyManagerProcessorSkipBatchBaseGas,
      "processorSkipBatchBaseGas split"
    );
    assertEq(
      proverStrictBatchBaseGas,
      poolProverStrictBatchBaseGas + subsidyManagerProverStrictBatchBaseGas,
      "proverStrictBatchBaseGas split"
    );
    assertEq(
      processorStrictPerItemGas,
      poolProcessorStrictPerItemGas + subsidyManagerProcessorStrictPerItemGas,
      "processorStrictPerItemGas split"
    );
    assertEq(
      processorSkipPerItemGas,
      poolProcessorSkipPerItemGas + subsidyManagerProcessorSkipPerItemGas,
      "processorSkipPerItemGas split"
    );
    assertEq(
      proverStrictPerItemGas,
      poolProverStrictPerItemGas + subsidyManagerProverStrictPerItemGas,
      "proverStrictPerItemGas split"
    );
  }
}
