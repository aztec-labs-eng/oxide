// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Test} from "forge-std/Test.sol";
import {OxideConstants} from "@generated/OxideConstants.gen.sol";

/// @notice Guards the deposit-subsidy config committed in `deploy/pricing/*.json` against the self-deposit farm.
///
///         `Pool.relayedDeposit` is a public entrypoint: a relayer can deposit into its own recipient commitment
///         and name itself relayer, so fee and deposit are a wash and its per-op P&L is `subsidy − real gas`. The
///         subsidy is priced on the SIPA sweep (gas `C = CHEAPEST_SIPA_SWEEP_GAS`), but a direct `relayedDeposit`
///         skips the SIPA wrapper and spends `d` gas less. Peak farmer profit over basefee is at the
///         uncapped→capped kink; it is negative for every basefee iff
///
///             d · (max + minFee − approximateMinProfit)  <  (minFee − approximateMinProfit) · C
///
///         The documented `minFee >= approximateMinProfit` alone is NOT sufficient: at equality the bound
///         collapses to `d < 0`. Raising `max` or shrinking the `minFee − approximateMinProfit` buffer walks the
///         config into the farmable region, so any pricing change is checked here.
contract DepositSubsidyFarmSafetyTest is Test {
  /// @dev Measured extra gas a real SIPA sweep pays over a direct `relayedDeposit` (proxy delegatecall, clone-arg
  ///      decode, rollupVersion/balanceOf reads, the exact-balance approve the pool zeroes each sweep, the Sweep
  ///      event). ~31k measured against the real Pool/Portal/manager/SIPA; rounded up as a conservative upper bound.
  ///      Recalibrate if the sweep path changes.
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
