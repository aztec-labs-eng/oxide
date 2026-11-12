// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositSubsidyGasRowsFixture} from "@test/subsidy-check/fork/DepositSubsidyGasRowsFixture.sol";

/// forge-config: default.isolate = true
contract DepositSubsidyGasRowsForkTest is DepositSubsidyGasRowsFixture {
  function _stageRows() internal override {
    _stageRow("daiDepositFirstSweep");
    _stageRow("daiDepositResweep");
    _stageRow("daiDepositFirstSweepUsdc");
    _stageRow("daiDepositResweepUsdc");
    _stageRow("daiDepositFirstSweepUsdt");
    _stageRow("daiDepositResweepUsdt");
    _stageRow("susdsDepositFirstSweep");
    _stageRow("susdsDepositResweep");
    _stageRow("steakusdcDepositFirstSweep");
    _stageRow("steakusdcDepositResweep");
    _stageRow("daiRegistrationFirstSweep");
    _stageRow("daiRegistrationSweep");
    _stageRow("daiRegistrationFirstSweepUsdc");
    _stageRow("daiRegistrationSweepUsdc");
    _stageRow("daiRegistrationFirstSweepUsdt");
    _stageRow("daiRegistrationSweepUsdt");
  }

  function test_GasRow_daiDepositFirstSweep_BoundsTheRelay() external {
    _checkRow("daiDepositFirstSweep");
  }

  function test_GasRow_daiDepositResweep_BoundsTheRelay() external {
    _checkRow("daiDepositResweep");
  }

  function test_GasRow_daiDepositFirstSweepUsdc_BoundsTheRelay() external {
    _checkRow("daiDepositFirstSweepUsdc");
  }

  function test_GasRow_daiDepositResweepUsdc_BoundsTheRelay() external {
    _checkRow("daiDepositResweepUsdc");
  }

  function test_GasRow_daiDepositFirstSweepUsdt_BoundsTheRelay() external {
    _checkRow("daiDepositFirstSweepUsdt");
  }

  function test_GasRow_daiDepositResweepUsdt_BoundsTheRelay() external {
    _checkRow("daiDepositResweepUsdt");
  }

  function test_GasRow_daiRegistrationFirstSweep_BoundsTheRelay() external {
    _checkRow("daiRegistrationFirstSweep");
  }

  function test_GasRow_daiRegistrationSweep_BoundsTheRelay() external {
    _checkRow("daiRegistrationSweep");
  }

  function test_GasRow_daiRegistrationFirstSweepUsdc_BoundsTheRelay() external {
    _checkRow("daiRegistrationFirstSweepUsdc");
  }

  function test_GasRow_daiRegistrationSweepUsdc_BoundsTheRelay() external {
    _checkRow("daiRegistrationSweepUsdc");
  }

  function test_GasRow_daiRegistrationFirstSweepUsdt_BoundsTheRelay() external {
    _checkRow("daiRegistrationFirstSweepUsdt");
  }

  function test_GasRow_daiRegistrationSweepUsdt_BoundsTheRelay() external {
    _checkRow("daiRegistrationSweepUsdt");
  }

  function test_GasRow_susdsDepositFirstSweep_BoundsTheRelay() external {
    _checkRow("susdsDepositFirstSweep");
  }

  function test_GasRow_susdsDepositResweep_BoundsTheRelay() external {
    _checkRow("susdsDepositResweep");
  }

  function test_GasRow_steakusdcDepositFirstSweep_BoundsTheRelay() external {
    _checkRow("steakusdcDepositFirstSweep");
  }

  function test_GasRow_steakusdcDepositResweep_BoundsTheRelay() external {
    _checkRow("steakusdcDepositResweep");
  }

  function test_Ceiling_daiDepositFirstSweep_BoundsTheHonestSweep() external {
    _checkCeiling("daiDepositFirstSweep");
  }

  function test_Ceiling_daiDepositResweep_BoundsTheHonestSweep() external {
    _checkCeiling("daiDepositResweep");
  }

  function test_Ceiling_daiDepositFirstSweepUsdc_BoundsTheHonestSweep() external {
    _checkCeiling("daiDepositFirstSweepUsdc");
  }

  function test_Ceiling_daiDepositResweepUsdc_BoundsTheHonestSweep() external {
    _checkCeiling("daiDepositResweepUsdc");
  }

  function test_Ceiling_daiDepositFirstSweepUsdt_BoundsTheHonestSweep() external {
    _checkCeiling("daiDepositFirstSweepUsdt");
  }

  function test_Ceiling_daiDepositResweepUsdt_BoundsTheHonestSweep() external {
    _checkCeiling("daiDepositResweepUsdt");
  }

  function test_Ceiling_daiRegistrationFirstSweep_BoundsTheHonestSweep() external {
    _checkCeiling("daiRegistrationFirstSweep");
  }

  function test_Ceiling_daiRegistrationSweep_BoundsTheHonestSweep() external {
    _checkCeiling("daiRegistrationSweep");
  }

  function test_Ceiling_daiRegistrationFirstSweepUsdc_BoundsTheHonestSweep() external {
    _checkCeiling("daiRegistrationFirstSweepUsdc");
  }

  function test_Ceiling_daiRegistrationSweepUsdc_BoundsTheHonestSweep() external {
    _checkCeiling("daiRegistrationSweepUsdc");
  }

  function test_Ceiling_daiRegistrationFirstSweepUsdt_BoundsTheHonestSweep() external {
    _checkCeiling("daiRegistrationFirstSweepUsdt");
  }

  function test_Ceiling_daiRegistrationSweepUsdt_BoundsTheHonestSweep() external {
    _checkCeiling("daiRegistrationSweepUsdt");
  }

  function test_Ceiling_susdsDepositFirstSweep_BoundsTheHonestSweep() external {
    _checkCeiling("susdsDepositFirstSweep");
  }

  function test_Ceiling_susdsDepositResweep_BoundsTheHonestSweep() external {
    _checkCeiling("susdsDepositResweep");
  }

  function test_Ceiling_steakusdcDepositFirstSweep_BoundsTheHonestSweep() external {
    _checkCeiling("steakusdcDepositFirstSweep");
  }

  function test_Ceiling_steakusdcDepositResweep_BoundsTheHonestSweep() external {
    _checkCeiling("steakusdcDepositResweep");
  }
}
