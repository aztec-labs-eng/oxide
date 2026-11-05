// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositSubsidyGasRowsFixture} from "@test/subsidy-check/fork/DepositSubsidyGasRowsFixture.sol";

contract DepositSubsidyGasRowsForkTest is DepositSubsidyGasRowsFixture {
  function _stageRows() internal override {
    _stageRow("daiDepositFirstSweep");
    _stageRow("daiDepositResweep");
    _stageRow("daiDepositFirstSweepUsdc");
    _stageRow("daiDepositResweepUsdc");
    _stageRow("daiDepositFirstSweepUsdt");
    _stageRow("daiDepositResweepUsdt");
    _stageRow("daiDepositFirstSweepUsdcIdleDai");
    _stageRow("daiDepositResweepUsdcIdleDai");
    _stageRow("daiDepositFirstSweepUsdtIdleDai");
    _stageRow("daiDepositResweepUsdtIdleDai");
    _stageRow("susdsDepositFirstSweep");
    _stageRow("susdsDepositResweep");
    _stageRow("daiRegistrationFirstSweep");
    _stageRow("daiRegistrationSweep");
    _stageRow("daiRegistrationFirstSweepUsdc");
    _stageRow("daiRegistrationSweepUsdc");
    _stageRow("daiRegistrationFirstSweepUsdt");
    _stageRow("daiRegistrationSweepUsdt");
    _stageRow("daiRegistrationFirstSweepUsdcIdleDai");
    _stageRow("daiRegistrationSweepUsdcIdleDai");
    _stageRow("daiRegistrationFirstSweepUsdtIdleDai");
    _stageRow("daiRegistrationSweepUsdtIdleDai");
  }

  function test_GivenADaiDepositFirstSweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiDepositFirstSweep");
  }

  function test_GivenADaiDepositResweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiDepositResweep");
  }

  function test_GivenAUsdcDepositFirstSweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiDepositFirstSweepUsdc");
  }

  function test_GivenAUsdcDepositResweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiDepositResweepUsdc");
  }

  function test_GivenAUsdtDepositFirstSweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiDepositFirstSweepUsdt");
  }

  function test_GivenAUsdtDepositResweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiDepositResweepUsdt");
  }

  function test_GivenAUsdcDepositFirstSweepOfASipaThatHoldsDai_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiDepositFirstSweepUsdcIdleDai");
  }

  function test_GivenAUsdcDepositResweepOfASipaThatHoldsDai_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiDepositResweepUsdcIdleDai");
  }

  function test_GivenAUsdtDepositFirstSweepOfASipaThatHoldsDai_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiDepositFirstSweepUsdtIdleDai");
  }

  function test_GivenAUsdtDepositResweepOfASipaThatHoldsDai_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiDepositResweepUsdtIdleDai");
  }

  function test_GivenADaiRegistrationFirstSweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiRegistrationFirstSweep");
  }

  function test_GivenADaiRegistrationSweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiRegistrationSweep");
  }

  function test_GivenAUsdcRegistrationFirstSweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiRegistrationFirstSweepUsdc");
  }

  function test_GivenAUsdcRegistrationSweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiRegistrationSweepUsdc");
  }

  function test_GivenAUsdtRegistrationFirstSweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiRegistrationFirstSweepUsdt");
  }

  function test_GivenAUsdtRegistrationSweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiRegistrationSweepUsdt");
  }

  function test_GivenAUsdcRegistrationFirstSweepOfASipaThatHoldsDai_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiRegistrationFirstSweepUsdcIdleDai");
  }

  function test_GivenAUsdcRegistrationSweepOfASipaThatHoldsDai_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiRegistrationSweepUsdcIdleDai");
  }

  function test_GivenAUsdtRegistrationFirstSweepOfASipaThatHoldsDai_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiRegistrationFirstSweepUsdtIdleDai");
  }

  function test_GivenAUsdtRegistrationSweepOfASipaThatHoldsDai_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("daiRegistrationSweepUsdtIdleDai");
  }

  function test_GivenASusdsDepositFirstSweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("susdsDepositFirstSweep");
  }

  function test_GivenASusdsDepositResweep_ThenItsGasRowBoundsTheRelay() external {
    _checkRow("susdsDepositResweep");
  }
}
