// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";

/// @notice Guards the gas a SIPA sweep burns on its way through the Pool into the Portal, so a cost added to the
///         deposit path shows up here rather than in a relayer's margin.
///
///         The figure is harness-local: the mocked Inbox insert and rollup reads are cheaper than the real ones, so
///         it tracks drift rather than standing in for a mainnet sweep. This is the bare sweep, which draws no
///         subsidy; what a subsidised sweep costs is measured by the sweep itself.
contract PoolDepositSweepGasTest is OxidePortalBase {
  uint256 internal constant SWEEP_AMOUNT = 100 ether;

  /// @dev Re-measure and update when the deposit path legitimately changes; the band absorbs solc churn. The generic
  ///      intent dispatch (Pool asks the registry's default resolution module `isSIPA`, which re-derives over its
  ///      blessed impls) sits in this figure.
  uint256 internal constant STEADY_SWEEP_GAS = 124_413;
  uint256 internal constant TOLERANCE = 1500;

  DepositFeeStore internal feeStore;
  DepositSIPA internal sipa;
  address internal relayer = makeAddr("relayer");

  /// @dev A deposit intent commits to its recipient: intentData is the recipient commitment, intentHash its keccak.
  function _depositIntent() internal pure returns (bytes memory) {
    return abi.encode(keccak256("recipient"));
  }

  function setUp() public override {
    super.setUp();
    _initialize();

    feeStore = new DepositFeeStore();
    sipa = DepositSIPA(
      sipaFactory.deploySIPA(
        sipaFactory.depositSIPAImplementation(),
        keccak256(_depositIntent()),
        makeAddr("recovery"),
        ROLLUP_VERSION,
        address(pool),
        address(feeStore),
        true
      )
    );
    // Funded here, in a separate tx, so the SIPA's balance slot is already non-zero when a measured sweep starts —
    // the state a relayer sweeping pre-funded SIPAs actually meets.
    underlying.mint(address(sipa), SWEEP_AMOUNT);
  }

  function test_SteadyStateSweepGas() external {
    // The first sweep pays for cold slots a re-sweep no longer touches.
    _sweep();
    uint256 a = _sweep();
    uint256 b = _sweep();

    console2.log("deposit sweep gas", a, b);
    assertApproxEqAbs(a, b, 200, "re-sweep gas not steady");
    assertApproxEqAbs(a, STEADY_SWEEP_GAS, TOLERANCE, "deposit sweep gas moved");
  }

  /// @dev Re-funding to the setUp amount returns the balance slot to its tx-start original, so each measured sweep
  ///      clears it the same way rather than compounding refunds.
  function _sweep() internal returns (uint256) {
    underlying.mint(address(sipa), SWEEP_AMOUNT);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");
    Vm.Gas memory g = vm.lastCallGas();
    return uint256(int256(uint256(g.gasTotalUsed)) - int256(g.gasRefunded));
  }
}
