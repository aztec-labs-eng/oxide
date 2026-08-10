// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {GasModelBase} from "@test/GasModelBase.t.sol";

/// @notice The subsidy-manager slice of the Oxide gas model: the `WithdrawalSubsidyManager`'s
///         own quote gas (per rail: batch base + per-op), the once-per-batch subsidy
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
      string.concat("GASJSON subsidyManagerProcessorBatchBaseGas ", vm.toString(subsidyManagerProcessorBatchBaseGas))
    );
    console2.log(
      string.concat("GASJSON subsidyManagerProverBatchBaseGas ", vm.toString(subsidyManagerProverBatchBaseGas))
    );
    console2.log(
      string.concat("GASJSON subsidyManagerProcessorPerItemGas ", vm.toString(subsidyManagerProcessorPerItemGas))
    );
    console2.log(string.concat("GASJSON subsidyManagerProverPerItemGas ", vm.toString(subsidyManagerProverPerItemGas)));
    console2.log(string.concat("GASJSON releaseSubsidyGas ", vm.toString(releaseSubsidyGas)));
    console2.log(string.concat("GASJSON zeroBalanceRecipientGasPremium ", vm.toString(zeroBalanceRecipientGasPremium)));
    console2.log(string.concat("GASJSON processorColdStartGasPremium ", vm.toString(processorColdStartGasPremium)));
    console2.log(string.concat("GASJSON proverColdStartGasPremium ", vm.toString(proverColdStartGasPremium)));
  }

  function _assertSubsidyManager() internal view {
    assertGt(subsidyManagerProcessorBatchBaseGas, 0, "subsidyManagerProcessorBatchBaseGas");
    assertGt(subsidyManagerProverBatchBaseGas, 0, "subsidyManagerProverBatchBaseGas");
    assertGt(subsidyManagerProcessorPerItemGas, 0, "subsidyManagerProcessorPerItemGas");
    assertGt(subsidyManagerProverPerItemGas, 0, "subsidyManagerProverPerItemGas");
    assertGt(releaseSubsidyGas, 0, "releaseSubsidyGas");
    assertGt(zeroBalanceRecipientGasPremium, 0, "zeroBalanceRecipientGasPremium");
    assertGt(processorColdStartGasPremium, 0, "processorColdStartGasPremium");
    assertGt(proverColdStartGasPremium, 0, "proverColdStartGasPremium");
    // Both rails resolve the withdrawal anchor with the same `archiveAt` + `getProvenCheckpointNumber` reads and
    // cool the same shared account set. The processor rail additionally cold-touches the FPC funder's token
    // balance slot (the `_runWithdraw` skim), so its once-per-batch cold-start premium is at least the prover's.
    assertGe(processorColdStartGasPremium, proverColdStartGasPremium, "processor cold-start >= prover cold-start");

    // The batch-base and per-item sums the on-chain manager consumes decompose exactly into their Pool
    // and subsidy-manager parts, for both rails (verified here since this test holds all three slices).
    assertEq(
      processorBatchBaseGas,
      poolProcessorBatchBaseGas + subsidyManagerProcessorBatchBaseGas,
      "processorBatchBaseGas split"
    );
    assertEq(proverBatchBaseGas, poolProverBatchBaseGas + subsidyManagerProverBatchBaseGas, "proverBatchBaseGas split");
    assertEq(
      processorPerItemGas, poolProcessorPerItemGas + subsidyManagerProcessorPerItemGas, "processorPerItemGas split"
    );
    assertEq(proverPerItemGas, poolProverPerItemGas + subsidyManagerProverPerItemGas, "proverPerItemGas split");
  }
}
