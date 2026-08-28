// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";

import {DepositFeeStore} from "@periphery/DepositFeeStore.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";

/// @notice Guards the gas a SIPA sweep burns on its way through DepositGateway into Portal.
///
///         The figure is harness-local: the mocked Inbox insert and rollup reads are cheaper than the real ones.
///         `CHEAPEST_PERMISSIONLESS_DEPOSIT_GAS`, which the deposit subsidy uses, is measured against the
///         real portal instead.
contract DepositGatewayDepositSweepGasTest is OxidePortalBase {
  uint256 internal constant SWEEP_AMOUNT = 100 ether;
  bytes32 internal constant RECIPIENT = keccak256("recipient");

  /// @dev Re-measure this value when the deposit path changes. The band absorbs compiler changes.
  uint256 internal constant STEADY_SWEEP_GAS = 124_974;
  uint256 internal constant STEADY_DIRECT_DEPOSIT_GAS = 96_102;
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
        address(depositGateway),
        address(feeStore),
        true
      )
    );
    // Funded here, in a separate tx, so the SIPA's balance slot is already non-zero when a measured sweep starts —
    // the state a relayer sweeping pre-funded SIPAs actually meets.
    underlying.mint(address(sipa), SWEEP_AMOUNT);
    underlying.approve(address(depositGateway), type(uint256).max);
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

  function test_SteadyStateDirectDepositGas() external {
    _directDeposit();
    uint256 a = _directDeposit();
    uint256 b = _directDeposit();

    console2.log("direct deposit gas", a, b);
    assertApproxEqAbs(a, b, 200, "direct deposit gas not steady");
    assertApproxEqAbs(a, STEADY_DIRECT_DEPOSIT_GAS, TOLERANCE, "direct deposit gas moved");
    assertLt(a, STEADY_SWEEP_GAS, "direct deposit must remain cheaper than a SIPA sweep");
  }

  /// @dev Re-funding to the setUp amount returns the balance slot to its tx-start original, so each measured sweep
  ///      clears it the same way rather than compounding refunds.
  function _sweep() internal returns (uint256) {
    underlying.mint(address(sipa), SWEEP_AMOUNT);
    sipa.sweep(address(underlying), relayer, address(depositSubsidyManager), _depositIntent(), "");
    Vm.Gas memory g = vm.lastCallGas();
    return uint256(int256(uint256(g.gasTotalUsed)) - int256(g.gasRefunded));
  }

  function _directDeposit() internal returns (uint256) {
    underlying.mint(address(this), SWEEP_AMOUNT);
    depositGateway.relayedDeposit(
      address(underlying), relayer, SWEEP_AMOUNT, RECIPIENT, address(depositSubsidyManager), address(feeStore)
    );
    Vm.Gas memory g = vm.lastCallGas();
    return uint256(int256(uint256(g.gasTotalUsed)) - int256(g.gasRefunded));
  }
}
