// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {
  StablecoinWithdrawalSubsidySettlementsFixture
} from "@test/subsidy-check/fork/StablecoinWithdrawalSubsidySettlementsFixture.sol";

/// forge-config: default.isolate = true
contract StablecoinWithdrawalSubsidySettlementsForkTest is StablecoinWithdrawalSubsidySettlementsFixture {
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

  function _walletTip() internal pure override returns (uint256) {
    return 1e17;
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalDai_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalDai", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalDai_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDai");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalDaiDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalDaiDonated", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalDaiDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiDonated");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalDaiGasShare_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalDaiGasShare", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalDaiGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiGasShare");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalDaiGasShareDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalDaiGasShareDonated", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalDaiGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiGasShareDonated");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalDaiSkippedGasShare_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalDaiSkippedGasShare", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalDaiSkippedGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiSkippedGasShare");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalDaiSkippedGasShareAllButWeth_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalDaiSkippedGasShareAllButWeth", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalDaiSkippedGasShareAllButWeth_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiSkippedGasShareAllButWeth");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalDaiSkippedGasShareDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalDaiSkippedGasShareDonated", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalDaiSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiSkippedGasShareDonated");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdc_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdc", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdc_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdc");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdcDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdcDonated", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdcDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcDonated");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdcGasShare_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdcGasShare", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdcGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcGasShare");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdcGasShareDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdcGasShareDonated", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdcGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcGasShareDonated");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdcSkippedGasShare_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdcSkippedGasShare", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdcSkippedGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcSkippedGasShare");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdcSkippedGasShareAllButWeth_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdcSkippedGasShareAllButWeth", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdcSkippedGasShareAllButWeth_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcSkippedGasShareAllButWeth");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdcSkippedGasShareDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdcSkippedGasShareDonated", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdcSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcSkippedGasShareDonated");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdt_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdt", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdt_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdt");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdtDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdtDonated", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdtDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdtDonated");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdtGasShare_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdtGasShare", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdtGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdtGasShare");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdtGasShareDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdtGasShareDonated", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdtGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdtGasShareDonated");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdtSkippedGasShare_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdtSkippedGasShare", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdtSkippedGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdtSkippedGasShare");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdtSkippedGasShareAllButWeth_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdtSkippedGasShareAllButWeth", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdtSkippedGasShareAllButWeth_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdtSkippedGasShareAllButWeth");
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdtSkippedGasShareDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdtSkippedGasShareDonated", false, false);
  }

  function test_Farm_v6prod_daiWithdrawalUsdtSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdtSkippedGasShareDonated");
  }

  function test_Gap_OX2447_v6prod_steakusdcWithdrawalSteakusdc_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("steakusdcWithdrawalSteakusdc", false, false);
  }

  function test_Farm_v6prod_steakusdcWithdrawalSteakusdc_GainsNothing() external {
    _assertGainsNothing("steakusdcWithdrawalSteakusdc");
  }

  function test_Gap_OX2447_v6prod_steakusdcWithdrawalSteakusdcDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("steakusdcWithdrawalSteakusdcDonated", false, false);
  }

  function test_Farm_v6prod_steakusdcWithdrawalSteakusdcDonated_GainsNothing() external {
    _assertGainsNothing("steakusdcWithdrawalSteakusdcDonated");
  }

  function test_Gap_OX2447_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShare_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("steakusdcWithdrawalSteakusdcSkippedGasShare", false, false);
  }

  function test_Farm_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShare_GainsNothing() external {
    _assertGainsNothing("steakusdcWithdrawalSteakusdcSkippedGasShare");
  }

  function test_Gap_OX2447_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShareAllButWeth_IsDeferredAndShortAtTheCorner()
    external
  {
    _assertShortAtTheCorner("steakusdcWithdrawalSteakusdcSkippedGasShareAllButWeth", false, false);
  }

  function test_Farm_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShareAllButWeth_GainsNothing() external {
    _assertGainsNothing("steakusdcWithdrawalSteakusdcSkippedGasShareAllButWeth");
  }

  function test_Gap_OX2447_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShareDonated_IsDeferredAndShortAtTheCorner()
    external
  {
    _assertShortAtTheCorner("steakusdcWithdrawalSteakusdcSkippedGasShareDonated", false, false);
  }

  function test_Farm_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("steakusdcWithdrawalSteakusdcSkippedGasShareDonated");
  }

  function test_Gap_OX2447_v6prod_susdsWithdrawalSusds_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("susdsWithdrawalSusds", false, false);
  }

  function test_Farm_v6prod_susdsWithdrawalSusds_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusds");
  }

  function test_Gap_OX2447_v6prod_susdsWithdrawalSusdsDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("susdsWithdrawalSusdsDonated", false, false);
  }

  function test_Farm_v6prod_susdsWithdrawalSusdsDonated_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusdsDonated");
  }

  function test_Gap_OX2447_v6prod_susdsWithdrawalSusdsSkippedGasShare_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("susdsWithdrawalSusdsSkippedGasShare", false, false);
  }

  function test_Farm_v6prod_susdsWithdrawalSusdsSkippedGasShare_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusdsSkippedGasShare");
  }

  function test_Gap_OX2447_v6prod_susdsWithdrawalSusdsSkippedGasShareAllButWeth_IsDeferredAndShortAtTheCorner()
    external
  {
    _assertShortAtTheCorner("susdsWithdrawalSusdsSkippedGasShareAllButWeth", false, false);
  }

  function test_Farm_v6prod_susdsWithdrawalSusdsSkippedGasShareAllButWeth_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusdsSkippedGasShareAllButWeth");
  }

  function test_Gap_OX2447_v6prod_susdsWithdrawalSusdsSkippedGasShareDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("susdsWithdrawalSusdsSkippedGasShareDonated", false, false);
  }

  function test_Farm_v6prod_susdsWithdrawalSusdsSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusdsSkippedGasShareDonated");
  }
}
