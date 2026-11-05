// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {DepositSubsidyFlowCorners} from "@test/subsidy-check/subsidies/DepositSubsidyFlowCorners.sol";

contract DepositSubsidyFlowCornersTest is DepositSubsidyFlowCorners {
  function test_Flow_v6prod_daiDepositFirstSweep_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiDepositFirstSweep());
  }

  function testFuzz_Flow_v6prod_daiDepositFirstSweep_IsLiveAtLowerPrices(uint256[5] memory _lower) external {
    _assertLiveAtLowerPrices(_v6prod_daiDepositFirstSweep(), _lower);
  }

  function _v6prod_daiDepositFirstSweep() internal pure returns (Flow memory) {
    return _flow(25e16, 35e16, 27e18, 396_000, 6500, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiDepositFirstSweepUsdc_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiDepositFirstSweepUsdc());
  }

  function testFuzz_Flow_v6prod_daiDepositFirstSweepUsdc_IsLiveAtLowerPrices(uint256[5] memory _lower) external {
    _assertLiveAtLowerPrices(_v6prod_daiDepositFirstSweepUsdc(), _lower);
  }

  function _v6prod_daiDepositFirstSweepUsdc() internal pure returns (Flow memory) {
    return _flow(25e16, 35e16, 27e18, 502_000, 2500, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2327_v6prod_daiDepositFirstSweepUsdcIdleDai_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiDepositFirstSweepUsdcIdleDai());
  }

  function _v6prod_daiDepositFirstSweepUsdcIdleDai() internal pure returns (Flow memory) {
    return _flow(25e16, 35e16, 27e18, 500_000, 17_600, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiDepositFirstSweepUsdt_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiDepositFirstSweepUsdt());
  }

  function testFuzz_Flow_v6prod_daiDepositFirstSweepUsdt_IsLiveAtLowerPrices(uint256[5] memory _lower) external {
    _assertLiveAtLowerPrices(_v6prod_daiDepositFirstSweepUsdt(), _lower);
  }

  function _v6prod_daiDepositFirstSweepUsdt() internal pure returns (Flow memory) {
    return _flow(25e16, 35e16, 27e18, 504_000, 2500, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2327_v6prod_daiDepositFirstSweepUsdtIdleDai_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiDepositFirstSweepUsdtIdleDai());
  }

  function _v6prod_daiDepositFirstSweepUsdtIdleDai() internal pure returns (Flow memory) {
    return _flow(25e16, 35e16, 27e18, 502_000, 17_600, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiDepositResweep_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiDepositResweep());
  }

  function testFuzz_Flow_v6prod_daiDepositResweep_IsLiveAtLowerPrices(uint256[5] memory _lower) external {
    _assertLiveAtLowerPrices(_v6prod_daiDepositResweep(), _lower);
  }

  function _v6prod_daiDepositResweep() internal pure returns (Flow memory) {
    return _flow(25e16, 35e16, 27e18, 311_000, 3500, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiDepositResweepUsdc_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiDepositResweepUsdc());
  }

  function testFuzz_Flow_v6prod_daiDepositResweepUsdc_IsLiveAtLowerPrices(uint256[5] memory _lower) external {
    _assertLiveAtLowerPrices(_v6prod_daiDepositResweepUsdc(), _lower);
  }

  function _v6prod_daiDepositResweepUsdc() internal pure returns (Flow memory) {
    return _flow(25e16, 35e16, 27e18, 422_000, 6600, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2327_v6prod_daiDepositResweepUsdcIdleDai_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiDepositResweepUsdcIdleDai());
  }

  function _v6prod_daiDepositResweepUsdcIdleDai() internal pure returns (Flow memory) {
    return _flow(25e16, 35e16, 27e18, 415_000, 13_100, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiDepositResweepUsdt_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiDepositResweepUsdt());
  }

  function testFuzz_Flow_v6prod_daiDepositResweepUsdt_IsLiveAtLowerPrices(uint256[5] memory _lower) external {
    _assertLiveAtLowerPrices(_v6prod_daiDepositResweepUsdt(), _lower);
  }

  function _v6prod_daiDepositResweepUsdt() internal pure returns (Flow memory) {
    return _flow(25e16, 35e16, 27e18, 424_000, 6600, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2327_v6prod_daiDepositResweepUsdtIdleDai_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiDepositResweepUsdtIdleDai());
  }

  function _v6prod_daiDepositResweepUsdtIdleDai() internal pure returns (Flow memory) {
    return _flow(25e16, 35e16, 27e18, 417_000, 13_500, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2320_v6prod_daiRegistrationFirstSweep_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiRegistrationFirstSweep());
  }

  function _v6prod_daiRegistrationFirstSweep() internal pure returns (Flow memory) {
    return _flow(5e17, 35e16, 27e18, 949_000, 39_700, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiRegistrationFirstSweepUsdc_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiRegistrationFirstSweepUsdc());
  }

  function testFuzz_Flow_v6prod_daiRegistrationFirstSweepUsdc_IsLiveAtLowerPrices(uint256[5] memory _lower) external {
    _assertLiveAtLowerPrices(_v6prod_daiRegistrationFirstSweepUsdc(), _lower);
  }

  function _v6prod_daiRegistrationFirstSweepUsdc() internal pure returns (Flow memory) {
    return _flow(5e17, 35e16, 27e18, 1_055_000, 13_300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2327_v6prod_daiRegistrationFirstSweepUsdcIdleDai_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiRegistrationFirstSweepUsdcIdleDai());
  }

  function _v6prod_daiRegistrationFirstSweepUsdcIdleDai() internal pure returns (Flow memory) {
    return _flow(5e17, 35e16, 27e18, 1_053_000, 17_600, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiRegistrationFirstSweepUsdt_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiRegistrationFirstSweepUsdt());
  }

  function testFuzz_Flow_v6prod_daiRegistrationFirstSweepUsdt_IsLiveAtLowerPrices(uint256[5] memory _lower) external {
    _assertLiveAtLowerPrices(_v6prod_daiRegistrationFirstSweepUsdt(), _lower);
  }

  function _v6prod_daiRegistrationFirstSweepUsdt() internal pure returns (Flow memory) {
    return _flow(5e17, 35e16, 27e18, 1_057_000, 11_400, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2327_v6prod_daiRegistrationFirstSweepUsdtIdleDai_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiRegistrationFirstSweepUsdtIdleDai());
  }

  function _v6prod_daiRegistrationFirstSweepUsdtIdleDai() internal pure returns (Flow memory) {
    return _flow(5e17, 35e16, 27e18, 1_055_000, 17_600, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2320_v6prod_daiRegistrationSweep_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiRegistrationSweep());
  }

  function _v6prod_daiRegistrationSweep() internal pure returns (Flow memory) {
    return _flow(5e17, 35e16, 27e18, 864_000, 36_600, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiRegistrationSweepUsdc_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiRegistrationSweepUsdc());
  }

  function testFuzz_Flow_v6prod_daiRegistrationSweepUsdc_IsLiveAtLowerPrices(uint256[5] memory _lower) external {
    _assertLiveAtLowerPrices(_v6prod_daiRegistrationSweepUsdc(), _lower);
  }

  function _v6prod_daiRegistrationSweepUsdc() internal pure returns (Flow memory) {
    return _flow(5e17, 35e16, 27e18, 970_000, 10_300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2327_v6prod_daiRegistrationSweepUsdcIdleDai_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiRegistrationSweepUsdcIdleDai());
  }

  function _v6prod_daiRegistrationSweepUsdcIdleDai() internal pure returns (Flow memory) {
    return _flow(5e17, 35e16, 27e18, 968_000, 17_000, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_daiRegistrationSweepUsdt_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_daiRegistrationSweepUsdt());
  }

  function testFuzz_Flow_v6prod_daiRegistrationSweepUsdt_IsLiveAtLowerPrices(uint256[5] memory _lower) external {
    _assertLiveAtLowerPrices(_v6prod_daiRegistrationSweepUsdt(), _lower);
  }

  function _v6prod_daiRegistrationSweepUsdt() internal pure returns (Flow memory) {
    return _flow(5e17, 35e16, 27e18, 972_000, 8300, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2327_v6prod_daiRegistrationSweepUsdtIdleDai_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_daiRegistrationSweepUsdtIdleDai());
  }

  function _v6prod_daiRegistrationSweepUsdtIdleDai() internal pure returns (Flow memory) {
    return _flow(5e17, 35e16, 27e18, 970_000, 17_000, 5.1 gwei, 5000e8);
  }

  function test_Gap_OX2320_v6prod_susdsDepositFirstSweep_IsShortAtItsTarget() external {
    _assertShortAtTheTarget(_v6prod_susdsDepositFirstSweep());
  }

  function _v6prod_susdsDepositFirstSweep() internal pure returns (Flow memory) {
    return _flow(25e16, 1e17, 12e18, 394_000, 4900, 5.1 gwei, 5000e8);
  }

  function test_Flow_v6prod_susdsDepositResweep_IsLiveAtItsTarget() external {
    _assertLiveAtTheTarget(_v6prod_susdsDepositResweep());
  }

  function testFuzz_Flow_v6prod_susdsDepositResweep_IsLiveAtLowerPrices(uint256[5] memory _lower) external {
    _assertLiveAtLowerPrices(_v6prod_susdsDepositResweep(), _lower);
  }

  function _v6prod_susdsDepositResweep() internal pure returns (Flow memory) {
    return _flow(25e16, 1e17, 12e18, 310_000, 2800, 5.1 gwei, 5000e8);
  }
}
