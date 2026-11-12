// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {
  StablecoinWithdrawalSubsidyGasRowsFixture
} from "@test/subsidy-check/fork/StablecoinWithdrawalSubsidyGasRowsFixture.sol";

/// forge-config: default.isolate = true
contract StablecoinWithdrawalSubsidyGasRowsForkTest is StablecoinWithdrawalSubsidyGasRowsFixture {
  function _stageRows() internal override {
    _stageRow("daiWithdrawalDai");
    _stageRow("daiWithdrawalDaiDonated");
    _stageRow("daiWithdrawalDaiGasShare");
    _stageRow("daiWithdrawalDaiGasShareDonated");
    _stageRow("daiWithdrawalDaiSkippedGasShare");
    _stageRow("daiWithdrawalDaiSkippedGasShareDonated");
    _stageRow("daiWithdrawalUsdc");
    _stageRow("daiWithdrawalUsdcDonated");
    _stageRow("daiWithdrawalUsdcGasShare");
    _stageRow("daiWithdrawalUsdcGasShareDonated");
    _stageRow("daiWithdrawalUsdcSkippedGasShare");
    _stageRow("daiWithdrawalUsdcSkippedGasShareDonated");
    _stageRow("daiWithdrawalUsdt");
    _stageRow("daiWithdrawalUsdtDonated");
    _stageRow("daiWithdrawalUsdtGasShare");
    _stageRow("daiWithdrawalUsdtGasShareDonated");
    _stageRow("daiWithdrawalUsdtSkippedGasShare");
    _stageRow("daiWithdrawalUsdtSkippedGasShareDonated");
    _stageRow("susdsWithdrawalSusds");
    _stageRow("susdsWithdrawalSusdsDonated");
    _stageRow("daiWithdrawalDaiSkippedGasShareAllButWeth");
    _stageRow("daiWithdrawalUsdcSkippedGasShareAllButWeth");
    _stageRow("daiWithdrawalUsdtSkippedGasShareAllButWeth");
    _stageRow("susdsWithdrawalSusdsSkippedGasShare");
    _stageRow("susdsWithdrawalSusdsSkippedGasShareDonated");
    _stageRow("susdsWithdrawalSusdsSkippedGasShareAllButWeth");
    _stageRow("steakusdcWithdrawalSteakusdc");
    _stageRow("steakusdcWithdrawalSteakusdcDonated");
    _stageRow("steakusdcWithdrawalSteakusdcSkippedGasShare");
    _stageRow("steakusdcWithdrawalSteakusdcSkippedGasShareDonated");
    _stageRow("steakusdcWithdrawalSteakusdcSkippedGasShareAllButWeth");
  }

  function test_GasRow_daiWithdrawalDai_BoundsTheRelay() external {
    _checkRow("daiWithdrawalDai");
  }

  function test_GasRow_daiWithdrawalDaiDonated_BoundsTheRelay() external {
    _checkRow("daiWithdrawalDaiDonated");
  }

  function test_GasRow_daiWithdrawalDaiGasShare_BoundsTheRelay() external {
    _checkRow("daiWithdrawalDaiGasShare");
  }

  function test_GasRow_daiWithdrawalDaiGasShareDonated_BoundsTheRelay() external {
    _checkRow("daiWithdrawalDaiGasShareDonated");
  }

  function test_GasRow_daiWithdrawalDaiSkippedGasShare_BoundsTheRelay() external {
    _checkRow("daiWithdrawalDaiSkippedGasShare");
  }

  function test_GasRow_daiWithdrawalDaiSkippedGasShareDonated_BoundsTheRelay() external {
    _checkRow("daiWithdrawalDaiSkippedGasShareDonated");
  }

  function test_GasRow_daiWithdrawalUsdc_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdc");
  }

  function test_GasRow_daiWithdrawalUsdcDonated_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdcDonated");
  }

  function test_GasRow_daiWithdrawalUsdcGasShare_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdcGasShare");
  }

  function test_GasRow_daiWithdrawalUsdcGasShareDonated_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdcGasShareDonated");
  }

  function test_GasRow_daiWithdrawalUsdcSkippedGasShare_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdcSkippedGasShare");
  }

  function test_GasRow_daiWithdrawalUsdcSkippedGasShareDonated_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdcSkippedGasShareDonated");
  }

  function test_GasRow_daiWithdrawalUsdt_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdt");
  }

  function test_GasRow_daiWithdrawalUsdtDonated_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdtDonated");
  }

  function test_GasRow_daiWithdrawalUsdtGasShare_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdtGasShare");
  }

  function test_GasRow_daiWithdrawalUsdtGasShareDonated_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdtGasShareDonated");
  }

  function test_GasRow_daiWithdrawalUsdtSkippedGasShare_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdtSkippedGasShare");
  }

  function test_GasRow_daiWithdrawalUsdtSkippedGasShareDonated_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdtSkippedGasShareDonated");
  }

  function test_GasRow_susdsWithdrawalSusds_BoundsTheRelay() external {
    _checkRow("susdsWithdrawalSusds");
  }

  function test_GasRow_susdsWithdrawalSusdsDonated_BoundsTheRelay() external {
    _checkRow("susdsWithdrawalSusdsDonated");
  }

  function test_GasRow_daiWithdrawalDaiSkippedGasShareAllButWeth_BoundsTheRelay() external {
    _checkRow("daiWithdrawalDaiSkippedGasShareAllButWeth");
  }

  function test_GasRow_daiWithdrawalUsdcSkippedGasShareAllButWeth_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdcSkippedGasShareAllButWeth");
  }

  function test_GasRow_daiWithdrawalUsdtSkippedGasShareAllButWeth_BoundsTheRelay() external {
    _checkRow("daiWithdrawalUsdtSkippedGasShareAllButWeth");
  }

  function test_GasRow_susdsWithdrawalSusdsSkippedGasShare_BoundsTheRelay() external {
    _checkRow("susdsWithdrawalSusdsSkippedGasShare");
  }

  function test_GasRow_susdsWithdrawalSusdsSkippedGasShareDonated_BoundsTheRelay() external {
    _checkRow("susdsWithdrawalSusdsSkippedGasShareDonated");
  }

  function test_GasRow_susdsWithdrawalSusdsSkippedGasShareAllButWeth_BoundsTheRelay() external {
    _checkRow("susdsWithdrawalSusdsSkippedGasShareAllButWeth");
  }

  function test_GasRow_steakusdcWithdrawalSteakusdc_BoundsTheRelay() external {
    _checkRow("steakusdcWithdrawalSteakusdc");
  }

  function test_GasRow_steakusdcWithdrawalSteakusdcDonated_BoundsTheRelay() external {
    _checkRow("steakusdcWithdrawalSteakusdcDonated");
  }

  function test_GasRow_steakusdcWithdrawalSteakusdcSkippedGasShare_BoundsTheRelay() external {
    _checkRow("steakusdcWithdrawalSteakusdcSkippedGasShare");
  }

  function test_GasRow_steakusdcWithdrawalSteakusdcSkippedGasShareDonated_BoundsTheRelay() external {
    _checkRow("steakusdcWithdrawalSteakusdcSkippedGasShareDonated");
  }

  function test_GasRow_steakusdcWithdrawalSteakusdcSkippedGasShareAllButWeth_BoundsTheRelay() external {
    _checkRow("steakusdcWithdrawalSteakusdcSkippedGasShareAllButWeth");
  }
}
