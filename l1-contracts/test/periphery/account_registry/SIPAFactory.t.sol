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
    bool resweepable
  ) public {
    address predicted = registry.predictSIPA(
      recipientCommitment, recoveryAddress, rollupVersion, pool, feeStore, resweepable
    );
    address deployed =
      registry.deploySIPAContract(recipientCommitment, recoveryAddress, rollupVersion, pool, feeStore, resweepable);

    assertEq(deployed, predicted);
    assertGt(deployed.code.length, 0);

    SIPA deposit = SIPA(deployed);
    assertEq(deposit.recipientCommitment(), recipientCommitment);
    assertEq(deposit.recoveryAddress(), recoveryAddress);
    assertEq(deposit.rollupVersion(), rollupVersion);
    assertEq(address(deposit.depositPool()), pool);
    assertEq(address(deposit.depositFeeStore()), feeStore);
    assertEq(address(deposit.sanctionsList()), address(sanctionsList));
    assertEq(deposit.resweepable(), resweepable);
  }

  // Salt is constant zero, so the same parameters always map to one address; a second deployment
  // is a CREATE2 collision and must revert (the deposit for a given resolution already exists).
  function test_deployTwiceWithSameParamsReverts() public {
    bytes32 recipientCommitment = keccak256("recipient-commitment");
    address recovery = makeAddr("recovery");

    registry.deploySIPAContract(
      recipientCommitment, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
    );

    vm.expectRevert();
    registry.deploySIPAContract(
      recipientCommitment, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
    );
  }

  // Every immutable arg feeds the init-code hash, so changing any one must move the address.
  function test_eachParamChangesAddress() public {
    bytes32 recipientCommitment = keccak256("recipient-commitment");
    address recovery = makeAddr("recovery");
    address base = registry.predictSIPA(
      recipientCommitment, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
    );

    assertNotEq(
      registry.predictSIPA(
        keccak256("other"), recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
      ),
      base
    );
    assertNotEq(
      registry.predictSIPA(
        recipientCommitment, address(1), ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
      ),
      base
    );
    assertNotEq(
      registry.predictSIPA(
        recipientCommitment, recovery, ROLLUP_VERSION + 1, address(depositPool), address(depositFeeStore), true
      ),
      base
    );
    assertNotEq(
      registry.predictSIPA(recipientCommitment, recovery, ROLLUP_VERSION, address(1), address(depositFeeStore), true),
      base
    );
    assertNotEq(
      registry.predictSIPA(recipientCommitment, recovery, ROLLUP_VERSION, address(depositPool), address(1), true), base
    );
    assertNotEq(
      registry.predictSIPA(
        recipientCommitment, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), false
      ),
      base
    );
  }
}
