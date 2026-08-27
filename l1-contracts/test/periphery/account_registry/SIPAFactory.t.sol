// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";

contract SIPAFactoryTest is AccountRegistryTestBase {
  function testFuzz_deployMatchesPredictionAndWiresImmutables(
    bytes32 intentHash,
    address recoveryAddress,
    uint256 rollupVersion,
    address pool,
    address feeStore,
    bool resweepable
  ) public {
    address impl = sipaFactory.depositSIPAImplementation();

    address predicted =
      sipaFactory.predictSIPA(impl, intentHash, recoveryAddress, rollupVersion, pool, feeStore, resweepable);
    address deployed =
      sipaFactory.deploySIPA(impl, intentHash, recoveryAddress, rollupVersion, pool, feeStore, resweepable);

    assertEq(deployed, predicted);
    assertGt(deployed.code.length, 0);

    SIPABase sipa = SIPABase(deployed);
    assertEq(sipa.intentHash(), intentHash);
    assertEq(sipa.recoveryAddress(), recoveryAddress);
    assertEq(sipa.rollupVersion(), rollupVersion);
    assertEq(address(sipa.depositPool()), pool);
    assertEq(sipa.depositFeeStore(), feeStore);
    assertEq(sipa.resweepable(), resweepable);
  }

  // Salt is constant zero, so the same parameters always map to one address; a second deployment
  // is a CREATE2 collision and must revert (the deposit for a given resolution already exists).
  function test_deployTwiceWithSameParamsReverts() public {
    address impl = sipaFactory.depositSIPAImplementation();
    bytes32 intentHash = keccak256("intent");
    address recovery = makeAddr("recovery");

    sipaFactory.deploySIPA(
      impl, intentHash, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
    );

    vm.expectRevert();
    sipaFactory.deploySIPA(
      impl, intentHash, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
    );
  }

  // Deployment is ungated, but a clone of a non-blessed implementation never authenticates as a SIPA against the
  // resolution module — the gate the deposit-subsidy farm protection relies on.
  function test_unblessedImplementationCloneFailsIsSIPA() public {
    // Byte-identical to the blessed deposit impl but at a different, unblessed address — the strongest impostor.
    address rogue = address(new DepositSIPA());
    address clone = sipaFactory.deploySIPA(
      rogue,
      keccak256("intent"),
      makeAddr("recovery"),
      ROLLUP_VERSION,
      address(depositPool),
      address(depositFeeStore),
      true
    );
    assertFalse(sipaResolver.isSIPA(clone));

    address blessed = sipaFactory.deploySIPA(
      sipaFactory.depositSIPAImplementation(),
      keccak256("intent"),
      makeAddr("recovery"),
      ROLLUP_VERSION,
      address(depositPool),
      address(depositFeeStore),
      true
    );
    assertTrue(sipaResolver.isSIPA(blessed));
  }

  // Every immutable arg — the implementation included — feeds the init-code hash, so changing any one moves the
  // address.
  function test_eachParamChangesAddress() public {
    address impl = sipaFactory.depositSIPAImplementation();
    bytes32 intentHash = keccak256("intent");
    address recovery = makeAddr("recovery");
    address base = sipaFactory.predictSIPA(
      impl, intentHash, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
    );

    // The implementation is the intent type, so a registration SIPA and a deposit SIPA for otherwise identical params
    // resolve to different addresses.
    assertNotEq(
      sipaFactory.predictSIPA(
        sipaFactory.registrationSIPAImplementation(),
        intentHash,
        recovery,
        ROLLUP_VERSION,
        address(depositPool),
        address(depositFeeStore),
        true
      ),
      base
    );
    assertNotEq(
      sipaFactory.predictSIPA(
        impl, keccak256("other"), recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
      ),
      base
    );
    assertNotEq(
      sipaFactory.predictSIPA(
        impl, intentHash, address(1), ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
      ),
      base
    );
    assertNotEq(
      sipaFactory.predictSIPA(
        impl, intentHash, recovery, ROLLUP_VERSION + 1, address(depositPool), address(depositFeeStore), true
      ),
      base
    );
    assertNotEq(
      sipaFactory.predictSIPA(impl, intentHash, recovery, ROLLUP_VERSION, address(1), address(depositFeeStore), true),
      base
    );
    assertNotEq(
      sipaFactory.predictSIPA(impl, intentHash, recovery, ROLLUP_VERSION, address(depositPool), address(1), true), base
    );
    assertNotEq(
      sipaFactory.predictSIPA(
        impl, intentHash, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), false
      ),
      base
    );
  }
}
