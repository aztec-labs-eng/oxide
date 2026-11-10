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
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalDai_SettlesButIsShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalDai", false, true);
  }

  function test_Farm_v6prod_daiWithdrawalDai_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDai");
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalDaiDonated_SettlesButIsShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalDaiDonated", false, true);
  }

  function test_Farm_v6prod_daiWithdrawalDaiDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiDonated");
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalDaiGasShare_SettlesButIsShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalDaiGasShare", false, true);
  }

  function test_Farm_v6prod_daiWithdrawalDaiGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiGasShare");
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalDaiGasShareDonated_SettlesButIsShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalDaiGasShareDonated", false, true);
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

  function test_Settle_v6prod_daiWithdrawalDaiSkippedGasShareAllButWeth_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalDaiSkippedGasShareAllButWeth");
  }

  function test_Farm_v6prod_daiWithdrawalDaiSkippedGasShareAllButWeth_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiSkippedGasShareAllButWeth");
  }

  function test_Settle_v6prod_daiWithdrawalDaiSkippedGasShareDonated_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalDaiSkippedGasShareDonated");
  }

  function test_Farm_v6prod_daiWithdrawalDaiSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalDaiSkippedGasShareDonated");
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalUsdc_SettlesButIsShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdc", false, true);
  }

  function test_Farm_v6prod_daiWithdrawalUsdc_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdc");
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalUsdcDonated_SettlesButIsShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdcDonated", false, true);
  }

  function test_Farm_v6prod_daiWithdrawalUsdcDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcDonated");
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalUsdcGasShare_SettlesButIsShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdcGasShare", false, true);
  }

  function test_Farm_v6prod_daiWithdrawalUsdcGasShare_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcGasShare");
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalUsdcGasShareDonated_SettlesButIsShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdcGasShareDonated", false, true);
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

  function test_Settle_v6prod_daiWithdrawalUsdcSkippedGasShareAllButWeth_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdcSkippedGasShareAllButWeth");
  }

  function test_Farm_v6prod_daiWithdrawalUsdcSkippedGasShareAllButWeth_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcSkippedGasShareAllButWeth");
  }

  function test_Settle_v6prod_daiWithdrawalUsdcSkippedGasShareDonated_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdcSkippedGasShareDonated");
  }

  function test_Farm_v6prod_daiWithdrawalUsdcSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdcSkippedGasShareDonated");
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalUsdt_SettlesButIsShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdt", false, true);
  }

  function test_Farm_v6prod_daiWithdrawalUsdt_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdt");
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalUsdtDonated_SettlesButIsShortAtTheCorner() external {
    _assertShortAtTheCorner("daiWithdrawalUsdtDonated", false, true);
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

  function test_Settle_v6prod_daiWithdrawalUsdtSkippedGasShareAllButWeth_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdtSkippedGasShareAllButWeth");
  }

  function test_Farm_v6prod_daiWithdrawalUsdtSkippedGasShareAllButWeth_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdtSkippedGasShareAllButWeth");
  }

  function test_Settle_v6prod_daiWithdrawalUsdtSkippedGasShareDonated_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiWithdrawalUsdtSkippedGasShareDonated");
  }

  function test_Farm_v6prod_daiWithdrawalUsdtSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("daiWithdrawalUsdtSkippedGasShareDonated");
  }

  function test_Gap_OX2417_v6prod_susdsWithdrawalSusds_SettlesButIsShortAtTheCorner() external {
    _assertShortAtTheCorner("susdsWithdrawalSusds", false, true);
  }

  function test_Farm_v6prod_susdsWithdrawalSusds_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusds");
  }

  function test_Gap_OX2417_v6prod_susdsWithdrawalSusdsDonated_SettlesButIsShortAtTheCorner() external {
    _assertShortAtTheCorner("susdsWithdrawalSusdsDonated", false, true);
  }

  function test_Farm_v6prod_susdsWithdrawalSusdsDonated_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusdsDonated");
  }

  function test_Settle_v6prod_susdsWithdrawalSusdsSkippedGasShare_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("susdsWithdrawalSusdsSkippedGasShare");
  }

  function test_Farm_v6prod_susdsWithdrawalSusdsSkippedGasShare_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusdsSkippedGasShare");
  }

  function test_Settle_v6prod_susdsWithdrawalSusdsSkippedGasShareAllButWeth_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("susdsWithdrawalSusdsSkippedGasShareAllButWeth");
  }

  function test_Farm_v6prod_susdsWithdrawalSusdsSkippedGasShareAllButWeth_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusdsSkippedGasShareAllButWeth");
  }

  function test_Settle_v6prod_susdsWithdrawalSusdsSkippedGasShareDonated_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("susdsWithdrawalSusdsSkippedGasShareDonated");
  }

  function test_Farm_v6prod_susdsWithdrawalSusdsSkippedGasShareDonated_GainsNothing() external {
    _assertGainsNothing("susdsWithdrawalSusdsSkippedGasShareDonated");
  }
}
