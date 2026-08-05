// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

/// @notice Guards the deposit-subsidy config committed in `deploy/pricing/*.json` against the self-deposit farm.
///
///             The deposit subsidy manager measures the gas subsidized as the minimum SIPA sweep.
///             But a relayer can call directly the pool, avoiding the sweep call entirely, and saving on gas.
///             This attack is unprofitable iff:
///
///             d · (max + minFee − approximateMinProfit)  <  (minFee − approximateMinProfit) · C
///             where:
///             - d is (CHEAPEST_SIPA_SWEEP_GAS - direct_deposit_gas)
///             - C is CHEAPEST_SIPA_SWEEP_GAS
contract DepositSubsidyFarmSafetyTest is Test {
  /// @dev Measured extra gas a real SIPA sweep pays over a direct `relayedDeposit`
  uint256 internal constant SIPA_WRAPPER_GAS_OVERHEAD = 32_000;

  function test_prodPricingIsFarmSafe() external view {
    _assertFarmSafe("../deploy/pricing/prod.json");
  }

  function test_testnetPricingIsFarmSafe() external view {
    _assertFarmSafe("../deploy/pricing/testnet.json");
  }

  /// @dev The bound must bite: a big cap and a zero fee/profit buffer are both farmable.
  function test_rejectsFarmableConfig() external pure {
    assertFalse(_isFarmSafe(0.1e18, 2e18, 0.25e18), "large max should be farmable");
    assertFalse(_isFarmSafe(0.1e18, 0.5e18, 0.1e18), "zero fee/profit buffer should be farmable");
  }

  function _assertFarmSafe(string memory _path) internal view {
    string memory json = vm.readFile(_path);
    uint256 minProfit = vm.parseUint(vm.parseJsonString(json, ".deposit_approximateMinProfit"));
    uint256 max = vm.parseUint(vm.parseJsonString(json, ".deposit_max"));
    uint256 minFee = vm.parseUint(vm.parseJsonString(json, ".deposit_minFee"));
    assertTrue(_isFarmSafe(minProfit, max, minFee), "deposit pricing is farmable: subsidy overpays direct-deposit gas");
  }

  function _isFarmSafe(uint256 _minProfit, uint256 _max, uint256 _minFee) internal pure returns (bool) {
    // A zero cap pays no subsidy, so nothing can be farmed.
    if (_max == 0) {
      return true;
    }
    if (_minFee < _minProfit) {
      return false;
    }
    uint256 lhs = SIPA_WRAPPER_GAS_OVERHEAD * (_max + _minFee - _minProfit);
    uint256 rhs = (_minFee - _minProfit) * OxideConstants.CHEAPEST_SIPA_SWEEP_GAS;
    return lhs < rhs;
  }
}
