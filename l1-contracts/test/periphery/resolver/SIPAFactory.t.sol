// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {SIPABase} from "@periphery/SIPABase.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {RegistriesTestBase} from "@test/periphery/registries/RegistriesTestBase.sol";
import {Errors} from "@periphery/Errors.sol";
import {RecoveryCommitmentLib} from "@periphery/RecoveryCommitmentLib.sol";
import {DEPOSIT_SWEEP_TIP} from "@test/helpers/ForwardingTableFixture.sol";
import {Clones} from "@oz/proxy/Clones.sol";
import {DepositSIPAFactory} from "@periphery/DepositSIPAFactory.sol";
import {IForwardingTable} from "@periphery/interfaces/IForwardingTable.sol";

contract SIPAFactoryTest is RegistriesTestBase {
  function testFuzz_deployMatchesPredictionAndWiresImmutables(
    bytes32 intentHash,
    bytes32 recoveryCommitment,
    uint256 rollupVersion,
    bool resweepable
  ) public {
    recoveryCommitment = bytes32(uint256(recoveryCommitment) >> (256 - RecoveryCommitmentLib.L2_FIELD_SAFE_BITS));

    address predicted =
      depositSIPAFactory.predictSIPA(intentHash, recoveryCommitment, rollupVersion, resweepable, forwardingTable);
    address deployed =
      depositSIPAFactory.deploySIPA(intentHash, recoveryCommitment, rollupVersion, resweepable, forwardingTable);

    assertEq(deployed, predicted);
    assertGt(deployed.code.length, 0);

    SIPABase sipa = SIPABase(deployed);
    assertEq(sipa.intentHash(), intentHash);
    assertEq(sipa.recoveryCommitment(), recoveryCommitment);
    assertEq(sipa.rollupVersion(), rollupVersion);
    assertEq(sipa.resweepable(), resweepable);
    assertEq(address(sipa.forwardingTable()), address(forwardingTable));
    assertEq(sipa.SIPA_FACTORY(), address(depositSIPAFactory), "the clone reads its factory from the implementation");
    assertTrue(depositSIPAFactory.isSIPA(deployed));
    (IOxidePortal portal_, uint256 sweepTip,) = sipa.route(address(mockUnderlying));
    assertEq(address(portal_), address(mockPortal), "the portal is the table's row");
    assertEq(sweepTip, DEPOSIT_SWEEP_TIP, "the tip is the table's row");
  }

  function test_eachFactoryDeploysAnImplementationBoundToItself() public view {
    assertEq(SIPABase(depositSIPAFactory.IMPLEMENTATION()).SIPA_FACTORY(), address(depositSIPAFactory));
    assertEq(SIPABase(registrationSIPAFactory.IMPLEMENTATION()).SIPA_FACTORY(), address(registrationSIPAFactory));
    assertEq(SIPABase(sipaFactories.addPasskey.IMPLEMENTATION()).SIPA_FACTORY(), address(sipaFactories.addPasskey));
  }

  function test_recoveryCommitmentLargerThanAFieldReverts() public {
    bytes32 large = bytes32(uint256(1) << RecoveryCommitmentLib.L2_FIELD_SAFE_BITS);

    vm.expectRevert(abi.encodeWithSelector(Errors.SIPAFactoryBase__RecoveryCommitmentTooLarge.selector, large));
    depositSIPAFactory.predictSIPA(keccak256("intent"), large, ROLLUP_VERSION, true, forwardingTable);
    vm.expectRevert(abi.encodeWithSelector(Errors.SIPAFactoryBase__RecoveryCommitmentTooLarge.selector, large));
    depositSIPAFactory.deploySIPA(keccak256("intent"), large, ROLLUP_VERSION, true, forwardingTable);
  }

  function test_deployTwiceWithSameParamsReverts() public {
    bytes32 intentHash = keccak256("intent");
    bytes32 recovery = _recovery();

    depositSIPAFactory.deploySIPA(intentHash, recovery, ROLLUP_VERSION, true, forwardingTable);

    vm.expectRevert();
    depositSIPAFactory.deploySIPA(intentHash, recovery, ROLLUP_VERSION, true, forwardingTable);
  }

  function test_aCloneOfAnotherFactorysImplementationIsNotASIPA() public {
    address registration =
      registrationSIPAFactory.deploySIPA(keccak256("intent"), _recovery(), ROLLUP_VERSION, true, forwardingTable);

    assertTrue(registrationSIPAFactory.isSIPA(registration));
    assertFalse(depositSIPAFactory.isSIPA(registration), "the clone runs another implementation");
  }

  function test_aCloneOfTheImplementationFromAnotherDeployerIsNotASIPA() public {
    bytes memory args = _args(forwardingTable);
    address created = Clones.cloneWithImmutableArgs(depositSIPAFactory.IMPLEMENTATION(), args);
    address derived = Clones.cloneDeterministicWithImmutableArgs(depositSIPAFactory.IMPLEMENTATION(), args, bytes32(0));

    assertFalse(depositSIPAFactory.isSIPA(created), "a CREATE clone is not at the factory's address");
    assertFalse(
      depositSIPAFactory.isSIPA(derived), "a CREATE2 clone of another deployer is not at the factory's address"
    );
  }

  function test_aContractThatIsNotACloneIsNotASIPA() public view {
    assertFalse(depositSIPAFactory.isSIPA(address(forwardingTable)));
    assertFalse(depositSIPAFactory.isSIPA(depositSIPAFactory.IMPLEMENTATION()));
    assertFalse(depositSIPAFactory.isSIPA(address(depositSIPAFactory)));
  }

  function test_aCloneWithShortArgsIsNotASIPA() public {
    bytes memory shortArgs = abi.encode(keccak256("intent"), bytes32(0), ROLLUP_VERSION, true);
    address clone = Clones.cloneWithImmutableArgs(depositSIPAFactory.IMPLEMENTATION(), shortArgs);

    assertFalse(depositSIPAFactory.isSIPA(clone));
  }

  function test_eachParamChangesAddress() public {
    bytes32 intentHash = keccak256("intent");
    bytes32 recovery = _recovery();
    address base = depositSIPAFactory.predictSIPA(intentHash, recovery, ROLLUP_VERSION, true, forwardingTable);

    assertNotEq(registrationSIPAFactory.predictSIPA(intentHash, recovery, ROLLUP_VERSION, true, forwardingTable), base);
    assertNotEq(
      depositSIPAFactory.predictSIPA(keccak256("other"), recovery, ROLLUP_VERSION, true, forwardingTable), base
    );
    assertNotEq(
      depositSIPAFactory.predictSIPA(intentHash, bytes32(uint256(1)), ROLLUP_VERSION, true, forwardingTable), base
    );
    assertNotEq(depositSIPAFactory.predictSIPA(intentHash, recovery, ROLLUP_VERSION + 1, true, forwardingTable), base);
    assertNotEq(depositSIPAFactory.predictSIPA(intentHash, recovery, ROLLUP_VERSION, false, forwardingTable), base);
    assertNotEq(
      depositSIPAFactory.predictSIPA(
        intentHash, recovery, ROLLUP_VERSION, true, IForwardingTable(makeAddr("otherTable"))
      ),
      base
    );
  }

  function _recovery() internal pure returns (bytes32) {
    return RecoveryCommitmentLib.deriveRecoveryCommitment(keccak256("recovery"), address(0));
  }

  function _args(IForwardingTable table) internal view returns (bytes memory) {
    return abi.encode(
      SIPABase.Args({
        intentHash: keccak256("intent"),
        recoveryCommitment: bytes32(0),
        rollupVersion: ROLLUP_VERSION,
        resweepable: true,
        table: table
      })
    );
  }
}
