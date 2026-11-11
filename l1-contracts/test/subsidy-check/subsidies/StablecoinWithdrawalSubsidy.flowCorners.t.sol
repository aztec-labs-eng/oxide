// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {
  StablecoinWithdrawalSubsidyFlowCorners
} from "@test/subsidy-check/subsidies/StablecoinWithdrawalSubsidyFlowCorners.sol";

contract StablecoinWithdrawalSubsidyFlowCornersTest is StablecoinWithdrawalSubsidyFlowCorners {
  function test_Gap_OX2447_v6prod_daiWithdrawalDai_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalDai());
  }

  function _v6prod_daiWithdrawalDai() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 301_000, 1300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalDaiDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalDaiDonated());
  }

  function _v6prod_daiWithdrawalDaiDonated() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 301_000, 1300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalDaiGasShare_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalDaiGasShare());
  }

  function _v6prod_daiWithdrawalDaiGasShare() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 411_000, 1300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalDaiGasShareDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalDaiGasShareDonated());
  }

  function _v6prod_daiWithdrawalDaiGasShareDonated() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 411_000, 1300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalDaiSkippedGasShare_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalDaiSkippedGasShare());
  }

  function _v6prod_daiWithdrawalDaiSkippedGasShare() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 322_000, 24_000, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalDaiSkippedGasShareAllButWeth_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalDaiSkippedGasShareAllButWeth());
  }

  function _v6prod_daiWithdrawalDaiSkippedGasShareAllButWeth() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 322_000, 24_000, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalDaiSkippedGasShareDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalDaiSkippedGasShareDonated());
  }

  function _v6prod_daiWithdrawalDaiSkippedGasShareDonated() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 322_000, 6900, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdc_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdc());
  }

  function _v6prod_daiWithdrawalUsdc() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 351_000, 1300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdcDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdcDonated());
  }

  function _v6prod_daiWithdrawalUsdcDonated() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 351_000, 1300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdcGasShare_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdcGasShare());
  }

  function _v6prod_daiWithdrawalUsdcGasShare() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 461_000, 1300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdcGasShareDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdcGasShareDonated());
  }

  function _v6prod_daiWithdrawalUsdcGasShareDonated() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 461_000, 1300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdcSkippedGasShare_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdcSkippedGasShare());
  }

  function _v6prod_daiWithdrawalUsdcSkippedGasShare() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 372_000, 24_000, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdcSkippedGasShareAllButWeth_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdcSkippedGasShareAllButWeth());
  }

  function _v6prod_daiWithdrawalUsdcSkippedGasShareAllButWeth() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 372_000, 24_000, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdcSkippedGasShareDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdcSkippedGasShareDonated());
  }

  function _v6prod_daiWithdrawalUsdcSkippedGasShareDonated() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 372_000, 6900, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdt_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdt());
  }

  function _v6prod_daiWithdrawalUsdt() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 411_000, 1300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdtDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdtDonated());
  }

  function _v6prod_daiWithdrawalUsdtDonated() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 411_000, 1300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdtGasShare_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdtGasShare());
  }

  function _v6prod_daiWithdrawalUsdtGasShare() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 521_000, 1300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdtGasShareDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdtGasShareDonated());
  }

  function _v6prod_daiWithdrawalUsdtGasShareDonated() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 521_000, 1300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdtSkippedGasShare_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdtSkippedGasShare());
  }

  function _v6prod_daiWithdrawalUsdtSkippedGasShare() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 432_000, 7800, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdtSkippedGasShareAllButWeth_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdtSkippedGasShareAllButWeth());
  }

  function _v6prod_daiWithdrawalUsdtSkippedGasShareAllButWeth() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 432_000, 24_000, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_daiWithdrawalUsdtSkippedGasShareDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdtSkippedGasShareDonated());
  }

  function _v6prod_daiWithdrawalUsdtSkippedGasShareDonated() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 432_000, 6900, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_steakusdcWithdrawalSteakusdc_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_steakusdcWithdrawalSteakusdc());
  }

  function _v6prod_steakusdcWithdrawalSteakusdc() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 314_000, 5100, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_steakusdcWithdrawalSteakusdcDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_steakusdcWithdrawalSteakusdcDonated());
  }

  function _v6prod_steakusdcWithdrawalSteakusdcDonated() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 314_000, 5100, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShare_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShare());
  }

  function _v6prod_steakusdcWithdrawalSteakusdcSkippedGasShare() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 335_000, 27_800, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShareAllButWeth_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShareAllButWeth());
  }

  function _v6prod_steakusdcWithdrawalSteakusdcSkippedGasShareAllButWeth() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 335_000, 27_800, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShareDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_steakusdcWithdrawalSteakusdcSkippedGasShareDonated());
  }

  function _v6prod_steakusdcWithdrawalSteakusdcSkippedGasShareDonated() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 335_000, 10_700, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_susdsWithdrawalSusds_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_susdsWithdrawalSusds());
  }

  function _v6prod_susdsWithdrawalSusds() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 308_000, 2400, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_susdsWithdrawalSusdsDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_susdsWithdrawalSusdsDonated());
  }

  function _v6prod_susdsWithdrawalSusdsDonated() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 308_000, 2400, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_susdsWithdrawalSusdsSkippedGasShare_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_susdsWithdrawalSusdsSkippedGasShare());
  }

  function _v6prod_susdsWithdrawalSusdsSkippedGasShare() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 329_000, 25_100, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_susdsWithdrawalSusdsSkippedGasShareAllButWeth_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_susdsWithdrawalSusdsSkippedGasShareAllButWeth());
  }

  function _v6prod_susdsWithdrawalSusdsSkippedGasShareAllButWeth() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 329_000, 25_100, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2447_v6prod_susdsWithdrawalSusdsSkippedGasShareDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_susdsWithdrawalSusdsSkippedGasShareDonated());
  }

  function _v6prod_susdsWithdrawalSusdsSkippedGasShareDonated() internal pure returns (Flow memory) {
    return _flow(1e17, 13e7, 25e16, 329_000, 8000, 5.1 gwei, 5000e8);
  }
}
