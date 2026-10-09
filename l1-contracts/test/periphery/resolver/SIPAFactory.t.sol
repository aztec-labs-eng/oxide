// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {ForwardingTable} from "@periphery/ForwardingTable.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {RegistriesTestBase} from "@test/periphery/registries/RegistriesTestBase.sol";
import {Errors} from "@periphery/Errors.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";

contract SIPAFactoryTest is RegistriesTestBase {
  function testFuzz_deployMatchesPredictionAndWiresImmutables(
    bytes32 intentHash,
    bytes32 recoveryCommitment,
    uint256 rollupVersion,
    bool resweepable
  ) public {
    recoveryCommitment = bytes32(uint256(recoveryCommitment) >> (256 - RecoveryCommitmentLib.L2_FIELD_SAFE_BITS));
    address impl = address(depositSIPAImplementation);

    address predicted =
      sipaFactory.predictSIPA(impl, forwardingTable, intentHash, recoveryCommitment, rollupVersion, resweepable);
    address deployed =
      sipaFactory.deploySIPA(impl, forwardingTable, intentHash, recoveryCommitment, rollupVersion, resweepable);

    assertEq(deployed, predicted);
    assertGt(deployed.code.length, 0);

    DepositSIPA sipa = DepositSIPA(deployed);
    assertEq(sipa.intentHash(), intentHash);
    assertEq(sipa.recoveryCommitment(), recoveryCommitment);
    assertEq(sipa.rollupVersion(), rollupVersion);
    assertEq(sipa.resweepable(), resweepable);
    assertEq(address(sipa.forwardingTable()), address(forwardingTable));
    assertTrue(sipa.isTableBased());
  }

  function test_recoveryCommitmentLargerThanAFieldReverts() public {
    address impl = address(depositSIPAImplementation);
    bytes32 large = bytes32(uint256(1) << RecoveryCommitmentLib.L2_FIELD_SAFE_BITS);

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPAFactory__RecoveryCommitmentTooLarge.selector, large));
    sipaFactory.predictSIPA(impl, forwardingTable, keccak256("intent"), large, ROLLUP_VERSION, true);
    vm.expectRevert(abi.encodeWithSelector(Errors.SIPAFactory__RecoveryCommitmentTooLarge.selector, large));
    sipaFactory.deploySIPA(impl, forwardingTable, keccak256("intent"), large, ROLLUP_VERSION, true);
  }

  function test_deployTwiceWithSameParamsReverts() public {
    address impl = address(depositSIPAImplementation);
    bytes32 intentHash = keccak256("intent");
    bytes32 recovery = RecoveryCommitmentLib.deriveRecoveryCommitment(keccak256("recovery"), address(0));

    sipaFactory.deploySIPA(impl, forwardingTable, intentHash, recovery, ROLLUP_VERSION, true);

    vm.expectRevert();
    sipaFactory.deploySIPA(impl, forwardingTable, intentHash, recovery, ROLLUP_VERSION, true);
  }

  function test_unblessedImplementationCloneFailsIsSIPA() public {
    address rogue = address(new DepositSIPA());
    address clone = sipaFactory.deploySIPA(
      rogue,
      forwardingTable,
      keccak256("intent"),
      RecoveryCommitmentLib.deriveRecoveryCommitment(keccak256("recovery"), address(0)),
      ROLLUP_VERSION,
      true
    );
    assertFalse(sipaFactory.isBlessed(clone));

    address blessed = sipaFactory.deploySIPA(
      address(depositSIPAImplementation),
      forwardingTable,
      keccak256("intent"),
      RecoveryCommitmentLib.deriveRecoveryCommitment(keccak256("recovery"), address(0)),
      ROLLUP_VERSION,
      true
    );
    assertTrue(sipaFactory.isBlessed(blessed));
  }

  function test_eachParamChangesAddress() public {
    address impl = address(depositSIPAImplementation);
    bytes32 intentHash = keccak256("intent");
    bytes32 recovery = RecoveryCommitmentLib.deriveRecoveryCommitment(keccak256("recovery"), address(0));
    address base = sipaFactory.predictSIPA(impl, forwardingTable, intentHash, recovery, ROLLUP_VERSION, true);

    assertNotEq(
      sipaFactory.predictSIPA(
        impl,
        IForwardingTable(
          address(
            new ForwardingTable(
              registryOwner, ROLLUP_VERSION, makeAddr("otherBeneficiary"), new IForwardingTable.InitialRow[](0)
            )
          )
        ),
        intentHash,
        recovery,
        ROLLUP_VERSION,
        true
      ),
      base
    );
    assertNotEq(
      sipaFactory.predictSIPA(
        address(registrationSIPAImplementation),
        IForwardingTable(address(0)),
        intentHash,
        recovery,
        ROLLUP_VERSION,
        true
      ),
      base
    );
    assertNotEq(
      sipaFactory.predictSIPA(impl, forwardingTable, keccak256("other"), recovery, ROLLUP_VERSION, true), base
    );
    assertNotEq(
      sipaFactory.predictSIPA(impl, forwardingTable, intentHash, bytes32(uint256(1)), ROLLUP_VERSION, true), base
    );
    assertNotEq(sipaFactory.predictSIPA(impl, forwardingTable, intentHash, recovery, ROLLUP_VERSION + 1, true), base);
    assertNotEq(sipaFactory.predictSIPA(impl, forwardingTable, intentHash, recovery, ROLLUP_VERSION, false), base);
  }

  function test_tableImplementationRejectsAZeroTable() public {
    vm.expectRevert(
      abi.encodeWithSelector(Errors.SIPAFactory__TableMismatch.selector, address(depositSIPAImplementation), address(0))
    );
    sipaFactory.predictSIPA(
      address(depositSIPAImplementation),
      IForwardingTable(address(0)),
      keccak256("intent"),
      RecoveryCommitmentLib.deriveRecoveryCommitment(keccak256("recovery"), address(0)),
      ROLLUP_VERSION,
      true
    );
  }

  function test_portalImplementationRejectsATable() public {
    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.SIPAFactory__TableMismatch.selector, address(registrationSIPAImplementation), address(forwardingTable)
      )
    );
    sipaFactory.predictSIPA(
      address(registrationSIPAImplementation),
      forwardingTable,
      keccak256("intent"),
      RecoveryCommitmentLib.deriveRecoveryCommitment(keccak256("recovery"), address(0)),
      ROLLUP_VERSION,
      true
    );
  }

  function test_blessingASecondTableImplementationReverts() public {
    DepositSIPA second = new DepositSIPA();
    vm.prank(registryOwner);
    vm.expectRevert(
      abi.encodeWithSelector(
        Errors.SIPAFactory__TableIntentAlreadyPointed.selector, uint8(1), address(depositSIPAImplementation)
      )
    );
    sipaFactory.bless(address(second));
  }
}
