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
    _stageRow("susdsWithdrawalSusdsSkippedGasShare");
    _stageRow("susdsWithdrawalSusdsSkippedGasShareDonated");
    _stageRow("steakusdcWithdrawalSteakusdc");
    _stageRow("steakusdcWithdrawalSteakusdcDonated");
    _stageRow("steakusdcWithdrawalSteakusdcSkippedGasShare");
    _stageRow("steakusdcWithdrawalSteakusdcSkippedGasShareDonated");
  }

  function _walletTip() internal pure override returns (uint256) {
    return 1e17;
  }

  function test_Settle_v6prod_daiWithdrawalDai_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalDai");
  }

  function test_Farm_v6prod_daiWithdrawalDai_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDai");
  }

  function test_Settle_v6prod_daiWithdrawalDaiDonated_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalDaiDonated");
  }

  function test_Farm_v6prod_daiWithdrawalDaiDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiDonated");
  }

  function test_Settle_v6prod_daiWithdrawalDaiGasShare_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalDaiGasShare");
  }

  function test_Farm_v6prod_daiWithdrawalDaiGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiGasShare");
  }

  function test_Settle_v6prod_daiWithdrawalDaiGasShareDonated_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalDaiGasShareDonated");
  }

  function test_Farm_v6prod_daiWithdrawalDaiGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiGasShareDonated");
  }

  function test_Settle_v6prod_daiWithdrawalDaiSkippedGasShare_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalDaiSkippedGasShare");
  }

  function test_Farm_v6prod_daiWithdrawalDaiSkippedGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiSkippedGasShare");
  }

  function test_Settle_v6prod_daiWithdrawalDaiSkippedGasShareDonated_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalDaiSkippedGasShareDonated");
  }

  function test_Farm_v6prod_daiWithdrawalDaiSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiSkippedGasShareDonated");
  }

  function test_Settle_v6prod_daiWithdrawalUsdc_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdc");
  }

  function test_Farm_v6prod_daiWithdrawalUsdc_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdc");
  }

  function test_Settle_v6prod_daiWithdrawalUsdcDonated_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdcDonated");
  }

  function test_Farm_v6prod_daiWithdrawalUsdcDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcDonated");
  }

  function test_Settle_v6prod_daiWithdrawalUsdcGasShare_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdcGasShare");
  }

  function test_Farm_v6prod_daiWithdrawalUsdcGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcGasShare");
  }

  function test_Settle_v6prod_daiWithdrawalUsdcGasShareDonated_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdcGasShareDonated");
  }

  function test_Farm_v6prod_daiWithdrawalUsdcGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcGasShareDonated");
  }

  function test_Settle_v6prod_daiWithdrawalUsdcSkippedGasShare_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdcSkippedGasShare");
  }

  function test_Farm_v6prod_daiWithdrawalUsdcSkippedGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcSkippedGasShare");
  }

  function test_Settle_v6prod_daiWithdrawalUsdcSkippedGasShareDonated_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdcSkippedGasShareDonated");
  }

  function test_Farm_v6prod_daiWithdrawalUsdcSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcSkippedGasShareDonated");
  }

  function test_Settle_v6prod_daiWithdrawalUsdt_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdt");
  }

  function test_Farm_v6prod_daiWithdrawalUsdt_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdt");
  }

  function test_Settle_v6prod_daiWithdrawalUsdtDonated_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdtDonated");
  }

  function test_Farm_v6prod_daiWithdrawalUsdtDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdtDonated");
  }

  function test_Settle_v6prod_daiWithdrawalUsdtGasShare_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdtGasShare");
  }

  function test_Farm_v6prod_daiWithdrawalUsdtGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdtGasShare");
  }

  function test_Settle_v6prod_daiWithdrawalUsdtGasShareDonated_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdtGasShareDonated");
  }

  function test_Farm_v6prod_daiWithdrawalUsdtGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdtGasShareDonated");
  }

  function test_Settle_v6prod_daiWithdrawalUsdtSkippedGasShare_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdtSkippedGasShare");
  }

  function test_Farm_v6prod_daiWithdrawalUsdtSkippedGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdtSkippedGasShare");
  }

  function test_Settle_v6prod_daiWithdrawalUsdtSkippedGasShareDonated_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdtSkippedGasShareDonated");
  }

  function test_Farm_v6prod_daiWithdrawalUsdtSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdtSkippedGasShareDonated");
  }

  function test_Gap_OX2496_v6prod_steakusdcWithdrawalSteakusdc_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("steakusdcWithdrawalSteakusdc", false, false);
  }

  function test_Farm_v6prod_steakusdcWithdrawalSteakusdc_GainsNothing() external {
    _assertGainsNothing("steakusdcWithdrawalSteakusdc");
  }

  function test_Gap_OX2496_v6prod_steakusdcWithdrawalSteakusdcDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("steakusdcWithdrawalSteakusdcDonated", false, false);
  }

  function test_Farm_v6prod_steakusdcWithdrawalSteakusdcDonated_GainsNothing() external {
    _assertGainsNothing("steakusdcWithdrawalSteakusdcDonated");
  }

  function test_Gap_OX2496_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShare_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("steakusdcWithdrawalSteakusdcSkippedGasShare", false, false);
  }

  function test_Farm_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShare_GainsNothing() external {
    _assertGainsNothing("steakusdcWithdrawalSteakusdcSkippedGasShare");
  }

  function test_Gap_OX2496_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShareDonated_IsDeferredAndShortAtTheCorner()
    external
  {
    _assertShortAtTheCorner("steakusdcWithdrawalSteakusdcSkippedGasShareDonated", false, false);
  }

  function test_Farm_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("steakusdcWithdrawalSteakusdcSkippedGasShareDonated");
  }

  function test_Gap_OX2495_v6prod_susdsWithdrawalSusds_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("susdsWithdrawalSusds", false, false);
  }

  function test_Farm_v6prod_susdsWithdrawalSusds_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusds");
  }

  function test_Gap_OX2495_v6prod_susdsWithdrawalSusdsDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("susdsWithdrawalSusdsDonated", false, false);
  }

  function test_Farm_v6prod_susdsWithdrawalSusdsDonated_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusdsDonated");
  }

  function test_Gap_OX2495_v6prod_susdsWithdrawalSusdsSkippedGasShare_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("susdsWithdrawalSusdsSkippedGasShare", false, false);
  }

  function test_Farm_v6prod_susdsWithdrawalSusdsSkippedGasShare_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusdsSkippedGasShare");
  }

  function test_Gap_OX2495_v6prod_susdsWithdrawalSusdsSkippedGasShareDonated_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("susdsWithdrawalSusdsSkippedGasShareDonated", false, false);
  }

  function test_Farm_v6prod_susdsWithdrawalSusdsSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusdsSkippedGasShareDonated");
  }
}
