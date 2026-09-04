// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistrationTestBase} from "./RegistrationTestBase.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/console2.sol";

/// @notice Guards the gas a registration sweep burns, so a cost added to the registration path shows up here rather
///         than in a relayer's margin. The sibling `Pool.depositSweepGas.t.sol` does the same for the plain deposit
///         path, and the gap between the two figures is what `registrationSweepGas` exists to price.
///
///         A registration sweep is always a first sweep — the name is claimed once — so unlike the deposit guard
///         this is a cold-slot figure. It is harness-local: the mocked Inbox insert is cheaper than the real one, by
///         the same margin the deposit guard carries (128_303 here against `CHEAPEST_SIPA_SWEEP_GAS`'s 174_000 e2e).
contract RegistrationSweepGasTest is RegistrationTestBase {
  uint256 internal constant DEPOSIT = 100 ether;

  /// @dev Re-measure and update when the registration path legitimately changes; the band absorbs solc churn.
  uint256 internal constant SWEEP_GAS = 652_880;
  uint256 internal constant TOLERANCE = 3000;

  /// @dev One cold registration sweep, measured net of refunds like the deposit guard.
  function _sweepGas() internal returns (uint256) {
    bytes memory registrationData = _registrationData(NAME_HASH, defaultOwner);
    SIPABase sipa = _deployAndFund(registrationData, DEPOSIT);

    _sweepRegistration(
      sipa,
      registrationData,
      _consentSig(bootstrapKey, registrationData),
      _domainAuth(NAME_HASH, defaultOwner, nextNonce++, block.timestamp + 1 days),
      _noTerms()
    );

    Vm.Gas memory g = vm.lastCallGas();
    return uint256(int256(uint256(g.gasTotalUsed)) - int256(g.gasRefunded));
  }

  function test_SweepGas() external {
    uint256 used = _sweepGas();
    console2.log("registration sweep gas", used);
    assertApproxEqAbs(used, SWEEP_GAS, TOLERANCE, "registration sweep gas moved");
  }
}
