// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPA} from "@periphery/SIPA.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";

contract SIPAFactoryTest is AccountRegistryTestBase {
  function testFuzz_deployMatchesPredictionAndWiresImmutables(
    bytes32 recipientCommitment,
    address recoveryAddress,
    uint256 rollupVersion,
    address pool,
    address feeStore,
    bool resweepable,
    bytes32 registration
  ) public {
    address predicted = registry.predictSIPA(
      recipientCommitment, recoveryAddress, rollupVersion, pool, feeStore, resweepable, registration
    );
    address deployed = registry.deploySIPAContract(
      recipientCommitment, recoveryAddress, rollupVersion, pool, feeStore, resweepable, registration
    );

    assertEq(deployed, predicted);
    assertGt(deployed.code.length, 0);

    SIPA deposit = SIPA(deployed);
    assertEq(deposit.recipientCommitment(), recipientCommitment);
    assertEq(deposit.recoveryAddress(), recoveryAddress);
    assertEq(deposit.rollupVersion(), rollupVersion);
    assertEq(address(deposit.depositPool()), pool);
    assertEq(address(deposit.depositFeeStore()), feeStore);
    assertEq(deposit.resweepable(), resweepable);
    assertEq(deposit.registration(), registration);
  }

  // Salt is constant zero, so the same parameters always map to one address; a second deployment
  // is a CREATE2 collision and must revert (the deposit for a given resolution already exists).
  function test_deployTwiceWithSameParamsReverts() public {
    bytes32 recipientCommitment = keccak256("recipient-commitment");
    address recovery = makeAddr("recovery");

    registry.deploySIPAContract(
      recipientCommitment, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true, bytes32(0)
    );

    vm.expectRevert();
    registry.deploySIPAContract(
      recipientCommitment, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true, bytes32(0)
    );
  }

  // Every immutable arg feeds the init-code hash, so changing any one must move the address.
  function test_eachParamChangesAddress() public {
    bytes32 recipientCommitment = keccak256("recipient-commitment");
    address recovery = makeAddr("recovery");
    address base = registry.predictSIPA(
      recipientCommitment, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true, bytes32(0)
    );

    assertNotEq(
      registry.predictSIPA(
        keccak256("other"), recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true, bytes32(0)
      ),
      base
    );
    assertNotEq(
      registry.predictSIPA(
        recipientCommitment,
        address(1),
        ROLLUP_VERSION,
        address(depositPool),
        address(depositFeeStore),
        true,
        bytes32(0)
      ),
      base
    );
    assertNotEq(
      registry.predictSIPA(
        recipientCommitment,
        recovery,
        ROLLUP_VERSION + 1,
        address(depositPool),
        address(depositFeeStore),
        true,
        bytes32(0)
      ),
      base
    );
    assertNotEq(
      registry.predictSIPA(
        recipientCommitment, recovery, ROLLUP_VERSION, address(1), address(depositFeeStore), true, bytes32(0)
      ),
      base
    );
    assertNotEq(
      registry.predictSIPA(
        recipientCommitment, recovery, ROLLUP_VERSION, address(depositPool), address(1), true, bytes32(0)
      ),
      base
    );
    assertNotEq(
      registry.predictSIPA(
        recipientCommitment, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), false, bytes32(0)
      ),
      base
    );
    // The registration commitment is part of the address, so a plain deposit and a registration for otherwise
    // identical parameters resolve to different SIPAs.
    assertNotEq(
      registry.predictSIPA(
        recipientCommitment,
        recovery,
        ROLLUP_VERSION,
        address(depositPool),
        address(depositFeeStore),
        true,
        keccak256("registration")
      ),
      base
    );
  }
}
