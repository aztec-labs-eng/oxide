// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {console2} from "forge-std/console2.sol";

import {GasModelBase} from "@test/GasModelBase.t.sol";

/// @notice The OxidePortal slice of the Oxide gas model: per-selector operation execution gas + calldata
///         (`processWithdrawal` for the processor rail, `consumeProverClaimContext` for the prover rail),
///         the per-Outbox-path-step and per-frozen-note marginals, the zero→non-zero recipient SSTORE
///         premium, the tip `release` (warm) plus the prover rail's cold-escrow premium, and the real bb
///         Honk verifier gas each refund proof costs. Emits the `oxide_portal_gas_model.json` config. The
///         full measurement lives in `GasModelBase`; this contract runs it and reports the Portal fields.
contract OxidePortalGasTest is GasModelBase {
  function test_MeasureOxidePortalGasModel() external givenPortalIsInitialized givenTeeIsRegistered("tee-portal-gas") {
    _measureAll();
    _reportOxidePortal();
    _assertOxidePortal();
  }

  function _reportOxidePortal() internal view {
    console2.log("=== OxidePortal gas / calldata model ===");
    console2.log(string.concat("GASJSON pathStepGas ", vm.toString(pathStepGas)));
    console2.log(string.concat("GASJSON perFrozenNoteGas ", vm.toString(perFrozenNoteGas)));
    console2.log(string.concat("GASJSON outboxConsumeGasPremium ", vm.toString(outboxConsumeGasPremium)));
    console2.log(string.concat("GASJSON releaseTipGas ", vm.toString(releaseTipGas)));
    console2.log(string.concat("GASJSON proverReleaseTipGasPremium ", vm.toString(proverReleaseTipGasPremium)));

    console2.log(string.concat("GASJSON perPathStepCalldataGas ", vm.toString(perPathStepCalldataGas)));
    console2.log(string.concat("GASJSON perFrozenNoteCalldataGas ", vm.toString(perFrozenNoteCalldataGas)));

    console2.log(string.concat("GASJSON realVerifyGas_frozenNotes ", vm.toString(realVerifyGasFrozenNotes)));
    console2.log(string.concat("GASJSON realVerifyGas_frozenDeposit ", vm.toString(realVerifyGasFrozenDeposit)));
    console2.log(string.concat("GASJSON realVerifyGas_unprocessedDeposit ", vm.toString(realVerifyGasUnprocessed)));

    console2.log(string.concat("GASJSON baseGas_withdraw ", vm.toString(baseGasWithdraw)));
    console2.log(string.concat("GASJSON baseCalldataGas_withdraw ", vm.toString(baseCalldataGasWithdraw)));
    console2.log(string.concat("GASJSON baseGas_refundWithdrawal ", vm.toString(baseGasRefundWithdrawal)));
    console2.log(
      string.concat("GASJSON baseCalldataGas_refundWithdrawal ", vm.toString(baseCalldataGasRefundWithdrawal))
    );
    console2.log(string.concat("GASJSON baseGas_refundFrozenNotes ", vm.toString(baseGasRefundFrozenNotes)));
    console2.log(
      string.concat("GASJSON baseCalldataGas_refundFrozenNotes ", vm.toString(baseCalldataGasRefundFrozenNotes))
    );
    console2.log(string.concat("GASJSON baseGas_refundFrozenDeposit ", vm.toString(baseGasRefundFrozenDeposit)));
    console2.log(
      string.concat("GASJSON baseCalldataGas_refundFrozenDeposit ", vm.toString(baseCalldataGasRefundFrozenDeposit))
    );
    console2.log(
      string.concat("GASJSON baseGas_refundUnprocessedDeposit ", vm.toString(baseGasRefundUnprocessedDeposit))
    );
    console2.log(
      string.concat(
        "GASJSON baseCalldataGas_refundUnprocessedDeposit ", vm.toString(baseCalldataGasRefundUnprocessedDeposit)
      )
    );
    console2.log(string.concat("GASJSON baseGas_proverWithdraw ", vm.toString(baseGasProverWithdraw)));
    console2.log(string.concat("GASJSON baseCalldataGas_proverWithdraw ", vm.toString(baseCalldataGasProverWithdraw)));
    console2.log(string.concat("GASJSON baseGas_proverRefundWithdrawal ", vm.toString(baseGasProverRefundWithdrawal)));
    console2.log(
      string.concat(
        "GASJSON baseCalldataGas_proverRefundWithdrawal ", vm.toString(baseCalldataGasProverRefundWithdrawal)
      )
    );
  }

  function _assertOxidePortal() internal view {
    assertGt(pathStepGas, 0, "pathStepGas");
    assertGt(perFrozenNoteGas, 0, "perFrozenNoteGas");
    assertGt(outboxConsumeGasPremium, 0, "outboxConsumeGasPremium");
    assertGt(releaseTipGas, 0, "releaseTipGas");
    assertGt(proverReleaseTipGasPremium, 0, "proverReleaseTipGasPremium");
    assertEq(perPathStepCalldataGas, 512, "perPathStepCalldataGas==512");
    assertEq(perFrozenNoteCalldataGas, 512, "perFrozenNoteCalldataGas==512");

    assertGt(realVerifyGasFrozenNotes, 0, "realVerifyGasFrozenNotes");
    assertGt(realVerifyGasFrozenDeposit, 0, "realVerifyGasFrozenDeposit");
    assertGt(realVerifyGasUnprocessed, 0, "realVerifyGasUnprocessed");

    assertGt(baseGasWithdraw, 0, "baseGasWithdraw");
    assertGt(baseCalldataGasWithdraw, 0, "baseCalldataGasWithdraw");
    assertGt(baseGasRefundWithdrawal, 0, "baseGasRefundWithdrawal");
    assertGt(baseCalldataGasRefundWithdrawal, 0, "baseCalldataGasRefundWithdrawal");
    assertGt(baseGasRefundFrozenNotes, 0, "baseGasRefundFrozenNotes");
    assertGt(baseCalldataGasRefundFrozenNotes, 0, "baseCalldataGasRefundFrozenNotes");
    assertGt(baseGasRefundFrozenDeposit, 0, "baseGasRefundFrozenDeposit");
    assertGt(baseCalldataGasRefundFrozenDeposit, 0, "baseCalldataGasRefundFrozenDeposit");
    assertGt(baseGasRefundUnprocessedDeposit, 0, "baseGasRefundUnprocessedDeposit");
    assertGt(baseCalldataGasRefundUnprocessedDeposit, 0, "baseCalldataGasRefundUnprocessedDeposit");
    assertGt(baseGasProverWithdraw, 0, "baseGasProverWithdraw");
    assertGt(baseCalldataGasProverWithdraw, 0, "baseCalldataGasProverWithdraw");
    assertGt(baseGasProverRefundWithdrawal, 0, "baseGasProverRefundWithdrawal");
    assertGt(baseCalldataGasProverRefundWithdrawal, 0, "baseCalldataGasProverRefundWithdrawal");

    // Real Honk verification dwarfs the bare Portal withdraw exec.
    assertGt(baseGasRefundFrozenNotes, baseGasWithdraw * 5, "frozenNotes >> withdraw");
    assertGt(baseGasRefundFrozenDeposit, baseGasWithdraw * 5, "frozenDeposit >> withdraw");
    assertGt(baseGasRefundUnprocessedDeposit, baseGasWithdraw * 5, "unprocessed >> withdraw");
  }
}
