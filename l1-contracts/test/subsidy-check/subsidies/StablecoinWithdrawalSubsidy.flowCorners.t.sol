// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {
  StablecoinWithdrawalSubsidyFlowCorners
} from "@test/subsidy-check/subsidies/StablecoinWithdrawalSubsidyFlowCorners.sol";

contract StablecoinWithdrawalSubsidyFlowCornersTest is StablecoinWithdrawalSubsidyFlowCorners {
  function test_Gap_OX2316_v6prod_daiWithdrawalDai_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalDai());
  }

  function _v6prod_daiWithdrawalDai() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 301_000, 1300, ROUTE_ASSET, false, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalDaiDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalDaiDonated());
  }

  function _v6prod_daiWithdrawalDaiDonated() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 301_000, 1300, ROUTE_ASSET, false, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalDaiGasShare_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalDaiGasShare());
  }

  function _v6prod_daiWithdrawalDaiGasShare() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 410_000, 1300, ROUTE_ASSET, true, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalDaiGasShareDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalDaiGasShareDonated());
  }

  function _v6prod_daiWithdrawalDaiGasShareDonated() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 410_000, 1300, ROUTE_ASSET, true, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiWithdrawalDaiSkippedGasShare_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiWithdrawalDaiSkippedGasShare());
  }

  function _v6prod_daiWithdrawalDaiSkippedGasShare() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 319_000, 24_000, ROUTE_ASSET, true, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiWithdrawalDaiSkippedGasShareAllButWeth_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiWithdrawalDaiSkippedGasShareAllButWeth());
  }

  function _v6prod_daiWithdrawalDaiSkippedGasShareAllButWeth() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 319_000, 24_000, ROUTE_ASSET, true, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiWithdrawalDaiSkippedGasShareDonated_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiWithdrawalDaiSkippedGasShareDonated());
  }

  function _v6prod_daiWithdrawalDaiSkippedGasShareDonated() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 319_000, 6900, ROUTE_ASSET, true, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalUsdc_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdc());
  }

  function _v6prod_daiWithdrawalUsdc() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 351_000, 1300, ROUTE_USDC, false, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalUsdcDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdcDonated());
  }

  function _v6prod_daiWithdrawalUsdcDonated() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 351_000, 1300, ROUTE_USDC, false, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalUsdcGasShare_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdcGasShare());
  }

  function _v6prod_daiWithdrawalUsdcGasShare() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 461_000, 1300, ROUTE_USDC, true, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalUsdcGasShareDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdcGasShareDonated());
  }

  function _v6prod_daiWithdrawalUsdcGasShareDonated() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 461_000, 1300, ROUTE_USDC, true, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiWithdrawalUsdcSkippedGasShare_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiWithdrawalUsdcSkippedGasShare());
  }

  function _v6prod_daiWithdrawalUsdcSkippedGasShare() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 369_000, 24_000, ROUTE_USDC, true, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiWithdrawalUsdcSkippedGasShareAllButWeth_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiWithdrawalUsdcSkippedGasShareAllButWeth());
  }

  function _v6prod_daiWithdrawalUsdcSkippedGasShareAllButWeth() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 369_000, 24_000, ROUTE_USDC, true, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiWithdrawalUsdcSkippedGasShareDonated_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiWithdrawalUsdcSkippedGasShareDonated());
  }

  function _v6prod_daiWithdrawalUsdcSkippedGasShareDonated() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 369_000, 6900, ROUTE_USDC, true, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalUsdt_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdt());
  }

  function _v6prod_daiWithdrawalUsdt() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 411_000, 1300, ROUTE_USDT, false, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2316_v6prod_daiWithdrawalUsdtDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiWithdrawalUsdtDonated());
  }

  function _v6prod_daiWithdrawalUsdtDonated() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 411_000, 1300, ROUTE_USDT, false, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiWithdrawalUsdtGasShare_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiWithdrawalUsdtGasShare());
  }

  function _v6prod_daiWithdrawalUsdtGasShare() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 520_000, 1300, ROUTE_USDT, true, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiWithdrawalUsdtGasShareDonated_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiWithdrawalUsdtGasShareDonated());
  }

  function _v6prod_daiWithdrawalUsdtGasShareDonated() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 521_000, 1300, ROUTE_USDT, true, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiWithdrawalUsdtSkippedGasShare_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiWithdrawalUsdtSkippedGasShare());
  }

  function _v6prod_daiWithdrawalUsdtSkippedGasShare() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 429_000, 7200, ROUTE_USDT, true, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiWithdrawalUsdtSkippedGasShareAllButWeth_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiWithdrawalUsdtSkippedGasShareAllButWeth());
  }

  function _v6prod_daiWithdrawalUsdtSkippedGasShareAllButWeth() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 429_000, 24_000, ROUTE_USDT, true, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiWithdrawalUsdtSkippedGasShareDonated_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiWithdrawalUsdtSkippedGasShareDonated());
  }

  function _v6prod_daiWithdrawalUsdtSkippedGasShareDonated() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 429_000, 6900, ROUTE_USDT, true, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2417_v6prod_susdsWithdrawalSusds_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_susdsWithdrawalSusds());
  }

  function _v6prod_susdsWithdrawalSusds() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 307_000, 2400, ROUTE_ASSET, false, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2417_v6prod_susdsWithdrawalSusdsDonated_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_susdsWithdrawalSusdsDonated());
  }

  function _v6prod_susdsWithdrawalSusdsDonated() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 307_000, 2400, ROUTE_ASSET, false, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_susdsWithdrawalSusdsSkippedGasShare_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_susdsWithdrawalSusdsSkippedGasShare());
  }

  function _v6prod_susdsWithdrawalSusdsSkippedGasShare() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 326_000, 25_100, ROUTE_ASSET, true, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_susdsWithdrawalSusdsSkippedGasShareAllButWeth_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_susdsWithdrawalSusdsSkippedGasShareAllButWeth());
  }

  function _v6prod_susdsWithdrawalSusdsSkippedGasShareAllButWeth() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 326_000, 25_100, ROUTE_ASSET, true, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_susdsWithdrawalSusdsSkippedGasShareDonated_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_susdsWithdrawalSusdsSkippedGasShareDonated());
  }

  function _v6prod_susdsWithdrawalSusdsSkippedGasShareDonated() internal pure returns (Flow memory) {
    return _flow(13e7, 25e16, 326_000, 8000, ROUTE_ASSET, true, 5.1 gwei, 5000e8);
  }
}
