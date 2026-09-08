// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositSIPA, DEPOSIT_FEE} from "@periphery/DepositSIPA.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {RegistriesTestBase} from "@test/periphery/registries/RegistriesTestBase.sol";

contract SIPAFactoryTest is RegistriesTestBase {
  function testFuzz_deployMatchesPredictionAndWiresImmutables(
    bytes32 intentHash,
    address recoveryAddress,
    uint256 rollupVersion,
    bool resweepable
  ) public {
    address impl = address(depositSIPAImplementation);

    address predicted = sipaFactory.predictSIPA(impl, intentHash, recoveryAddress, rollupVersion, resweepable);
    address deployed = sipaFactory.deploySIPA(impl, intentHash, recoveryAddress, rollupVersion, resweepable);

    assertEq(deployed, predicted);
    assertGt(deployed.code.length, 0);

    SIPABase sipa = SIPABase(deployed);
    assertEq(sipa.intentHash(), intentHash);
    assertEq(sipa.recoveryAddress(), recoveryAddress);
    assertEq(sipa.rollupVersion(), rollupVersion);
    assertEq(sipa.resweepable(), resweepable);
    // The plumbing is the implementation's, whatever a caller fuzzed into the args.
    assertEq(address(sipa.depositPool()), address(depositPool), "the pool is the implementation's, not an argument");
    assertEq(sipa.depositFee(), DEPOSIT_FEE, "the fee is the implementation's, not an argument");
  }

  // Salt is constant zero: a second deployment with the same params is a CREATE2 collision.
  function test_deployTwiceWithSameParamsReverts() public {
    address impl = address(depositSIPAImplementation);
    bytes32 intentHash = keccak256("intent");
    address recovery = makeAddr("recovery");

    sipaFactory.deploySIPA(impl, intentHash, recovery, ROLLUP_VERSION, true);

    vm.expectRevert();
    sipaFactory.deploySIPA(impl, intentHash, recovery, ROLLUP_VERSION, true);
  }

  // A clone of a non-blessed implementation never authenticates as a SIPA against the module.
  function test_unblessedImplementationCloneFailsIsSIPA() public {
    address rogue = address(new DepositSIPA(IDepositPool(address(depositPool)), DEPOSIT_FEE));
    address clone = sipaFactory.deploySIPA(rogue, keccak256("intent"), makeAddr("recovery"), ROLLUP_VERSION, true);
    assertFalse(sipaFactory.isBlessed(clone));

    address blessed = sipaFactory.deploySIPA(
      address(depositSIPAImplementation), keccak256("intent"), makeAddr("recovery"), ROLLUP_VERSION, true
    );
    assertTrue(sipaFactory.isBlessed(blessed));
  }

  // Every immutable arg feeds the init-code hash, so changing any one moves the address.
  function test_eachParamChangesAddress() public {
    address impl = address(depositSIPAImplementation);
    bytes32 intentHash = keccak256("intent");
    address recovery = makeAddr("recovery");
    address base = sipaFactory.predictSIPA(impl, intentHash, recovery, ROLLUP_VERSION, true);

    assertNotEq(
      sipaFactory.predictSIPA(address(registrationSIPAImplementation), intentHash, recovery, ROLLUP_VERSION, true), base
    );
    assertNotEq(sipaFactory.predictSIPA(impl, keccak256("other"), recovery, ROLLUP_VERSION, true), base);
    assertNotEq(sipaFactory.predictSIPA(impl, intentHash, address(1), ROLLUP_VERSION, true), base);
    assertNotEq(sipaFactory.predictSIPA(impl, intentHash, recovery, ROLLUP_VERSION + 1, true), base);
    assertNotEq(sipaFactory.predictSIPA(impl, intentHash, recovery, ROLLUP_VERSION, false), base);
  }
}
