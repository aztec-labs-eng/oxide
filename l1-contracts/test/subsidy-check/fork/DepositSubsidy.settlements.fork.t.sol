// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositSubsidySettlementsFixture} from "@test/subsidy-check/fork/DepositSubsidySettlementsFixture.sol";

/// forge-config: default.isolate = true
contract DepositSubsidySettlementsForkTest is DepositSubsidySettlementsFixture {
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
    _stageRow("daiRegistrationFirstSweepTwoPasskeys");
    _stageRow("daiRegistrationSweepTwoPasskeys");
    _stageRow("daiRegistrationFirstSweepUsdcTwoPasskeys");
    _stageRow("daiRegistrationSweepUsdcTwoPasskeys");
    _stageRow("daiRegistrationFirstSweepUsdtTwoPasskeys");
    _stageRow("daiRegistrationSweepUsdtTwoPasskeys");
  }

  function test_Settle_v6prod_daiDepositFirstSweep_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiDepositFirstSweep");
  }

  function test_Farm_v6prod_daiDepositFirstSweep_GainsNothing() external {
    _assertGainsNothing("daiDepositFirstSweep");
  }

  function test_Settle_v6prod_daiDepositFirstSweepUsdc_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiDepositFirstSweepUsdc");
  }

  function test_Farm_v6prod_daiDepositFirstSweepUsdc_GainsNothing() external {
    _assertGainsNothing("daiDepositFirstSweepUsdc");
  }

  function test_Settle_v6prod_daiDepositFirstSweepUsdt_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiDepositFirstSweepUsdt");
  }

  function test_Farm_v6prod_daiDepositFirstSweepUsdt_GainsNothing() external {
    _assertGainsNothing("daiDepositFirstSweepUsdt");
  }

  function test_Settle_v6prod_daiDepositResweep_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiDepositResweep");
  }

  function test_Farm_v6prod_daiDepositResweep_GainsNothing() external {
    _assertGainsNothing("daiDepositResweep");
  }

  function test_Settle_v6prod_daiDepositResweepUsdc_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiDepositResweepUsdc");
  }

  function test_Farm_v6prod_daiDepositResweepUsdc_GainsNothing() external {
    _assertGainsNothing("daiDepositResweepUsdc");
  }

  function test_Settle_v6prod_daiDepositResweepUsdt_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("daiDepositResweepUsdt");
  }

  function test_Farm_v6prod_daiDepositResweepUsdt_GainsNothing() external {
    _assertGainsNothing("daiDepositResweepUsdt");
  }

  function test_Gap_OX2325_v6prod_daiRegistrationFirstSweep_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiRegistrationFirstSweep", true, false);
  }

  function test_Farm_v6prod_daiRegistrationFirstSweep_GainsNothing() external {
    _assertGainsNothing("daiRegistrationFirstSweep");
  }

  function test_Gap_OX2325_v6prod_daiRegistrationFirstSweepTwoPasskeys_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiRegistrationFirstSweepTwoPasskeys", true, false);
  }

  function test_Farm_v6prod_daiRegistrationFirstSweepTwoPasskeys_GainsNothing() external {
    _assertGainsNothing("daiRegistrationFirstSweepTwoPasskeys");
  }

  function test_Gap_OX2325_v6prod_daiRegistrationFirstSweepUsdc_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiRegistrationFirstSweepUsdc", true, false);
  }

  function test_Farm_v6prod_daiRegistrationFirstSweepUsdc_GainsNothing() external {
    _assertGainsNothing("daiRegistrationFirstSweepUsdc");
  }

  function test_Gap_OX2325_v6prod_daiRegistrationFirstSweepUsdcTwoPasskeys_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiRegistrationFirstSweepUsdcTwoPasskeys", true, false);
  }

  function test_Farm_v6prod_daiRegistrationFirstSweepUsdcTwoPasskeys_GainsNothing() external {
    _assertGainsNothing("daiRegistrationFirstSweepUsdcTwoPasskeys");
  }

  function test_Gap_OX2325_v6prod_daiRegistrationFirstSweepUsdt_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiRegistrationFirstSweepUsdt", true, false);
  }

  function test_Farm_v6prod_daiRegistrationFirstSweepUsdt_GainsNothing() external {
    _assertGainsNothing("daiRegistrationFirstSweepUsdt");
  }

  function test_Gap_OX2325_v6prod_daiRegistrationFirstSweepUsdtTwoPasskeys_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiRegistrationFirstSweepUsdtTwoPasskeys", true, false);
  }

  function test_Farm_v6prod_daiRegistrationFirstSweepUsdtTwoPasskeys_GainsNothing() external {
    _assertGainsNothing("daiRegistrationFirstSweepUsdtTwoPasskeys");
  }

  function test_Gap_OX2325_v6prod_daiRegistrationSweep_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiRegistrationSweep", true, false);
  }

  function test_Farm_v6prod_daiRegistrationSweep_GainsNothing() external {
    _assertGainsNothing("daiRegistrationSweep");
  }

  function test_Gap_OX2325_v6prod_daiRegistrationSweepTwoPasskeys_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiRegistrationSweepTwoPasskeys", true, false);
  }

  function test_Farm_v6prod_daiRegistrationSweepTwoPasskeys_GainsNothing() external {
    _assertGainsNothing("daiRegistrationSweepTwoPasskeys");
  }

  function test_Gap_OX2325_v6prod_daiRegistrationSweepUsdc_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiRegistrationSweepUsdc", true, false);
  }

  function test_Farm_v6prod_daiRegistrationSweepUsdc_GainsNothing() external {
    _assertGainsNothing("daiRegistrationSweepUsdc");
  }

  function test_Gap_OX2325_v6prod_daiRegistrationSweepUsdcTwoPasskeys_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiRegistrationSweepUsdcTwoPasskeys", true, false);
  }

  function test_Farm_v6prod_daiRegistrationSweepUsdcTwoPasskeys_GainsNothing() external {
    _assertGainsNothing("daiRegistrationSweepUsdcTwoPasskeys");
  }

  function test_Gap_OX2325_v6prod_daiRegistrationSweepUsdt_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiRegistrationSweepUsdt", true, false);
  }

  function test_Farm_v6prod_daiRegistrationSweepUsdt_GainsNothing() external {
    _assertGainsNothing("daiRegistrationSweepUsdt");
  }

  function test_Gap_OX2325_v6prod_daiRegistrationSweepUsdtTwoPasskeys_IsDeferredAndShortAtTheCorner() external {
    _assertShortAtTheCorner("daiRegistrationSweepUsdtTwoPasskeys", true, false);
  }

  function test_Farm_v6prod_daiRegistrationSweepUsdtTwoPasskeys_GainsNothing() external {
    _assertGainsNothing("daiRegistrationSweepUsdtTwoPasskeys");
  }

  function test_Settle_v6prod_susdsDepositFirstSweep_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("susdsDepositFirstSweep");
  }

  function test_Gap_OX2234_v6prod_susdsDepositFirstSweep_Farms() external {
    _assertFarms("susdsDepositFirstSweep");
  }

  function test_Settle_v6prod_susdsDepositResweep_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("susdsDepositResweep");
  }

  function test_Gap_OX2234_v6prod_susdsDepositResweep_Farms() external {
    _assertFarms("susdsDepositResweep");
  }

  function test_Settle_v6prod_steakusdcDepositFirstSweep_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("steakusdcDepositFirstSweep");
  }

  function test_Gap_OX2234_v6prod_steakusdcDepositFirstSweep_Farms() external {
    _assertFarms("steakusdcDepositFirstSweep");
  }

  function test_Settle_v6prod_steakusdcDepositResweep_IsLiveAtTheCorner() external {
    _assertLiveAtTheCorner("steakusdcDepositResweep");
  }

  function test_Gap_OX2234_v6prod_steakusdcDepositResweep_Farms() external {
    _assertFarms("steakusdcDepositResweep");
  }
}
