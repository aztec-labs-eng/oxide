// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {StealthDeposit} from "../../src/deposit/StealthDeposit.sol";
import {RegistryTestBase} from "./RegistryTestBase.sol";

contract DepositFactoryTest is RegistryTestBase {
  function testFuzz_deployMatchesPredictionAndWiresImmutables(
    bytes32 recipientHash,
    address recoveryAddress,
    uint32 rollupVersion,
    address pool,
    address subsidy
  ) public {
    address predicted = registry.predictDepositAddress(recipientHash, recoveryAddress, rollupVersion, pool, subsidy);
    address deployed = registry.deployDeposit(recipientHash, recoveryAddress, rollupVersion, pool, subsidy);

    assertEq(deployed, predicted);
    assertGt(deployed.code.length, 0);

    StealthDeposit deposit = StealthDeposit(deployed);
    assertEq(deposit.recipientHash(), recipientHash);
    assertEq(deposit.recoveryAddress(), recoveryAddress);
    assertEq(deposit.rollupVersion(), rollupVersion);
    assertEq(address(deposit.depositPool()), pool);
    assertEq(deposit.subsidyManager(), subsidy);
  }

  // Salt is constant zero, so the same parameters always map to one address; a second deployment
  // is a CREATE2 collision and must revert (the deposit for a given resolution already exists).
  function test_deployTwiceWithSameParamsReverts() public {
    bytes32 recipientHash = keccak256("recipient-hash");
    address recovery = makeAddr("recovery");

    registry.deployDeposit(recipientHash, recovery, ROLLUP_VERSION, address(depositPool), subsidyManager);

    vm.expectRevert();
    registry.deployDeposit(recipientHash, recovery, ROLLUP_VERSION, address(depositPool), subsidyManager);
  }

  // Every constructor argument feeds the init-code hash, so changing any one must move the address.
  function test_eachParamChangesAddress() public {
    bytes32 recipientHash = keccak256("recipient-hash");
    address recovery = makeAddr("recovery");
    address base =
      registry.predictDepositAddress(recipientHash, recovery, ROLLUP_VERSION, address(depositPool), subsidyManager);

    assertNotEq(
      registry.predictDepositAddress(
        keccak256("other"), recovery, ROLLUP_VERSION, address(depositPool), subsidyManager
      ),
      base
    );
    assertNotEq(
      registry.predictDepositAddress(recipientHash, address(1), ROLLUP_VERSION, address(depositPool), subsidyManager),
      base
    );
    assertNotEq(
      registry.predictDepositAddress(recipientHash, recovery, ROLLUP_VERSION + 1, address(depositPool), subsidyManager),
      base
    );
    assertNotEq(
      registry.predictDepositAddress(recipientHash, recovery, ROLLUP_VERSION, address(1), subsidyManager), base
    );
    assertNotEq(
      registry.predictDepositAddress(recipientHash, recovery, ROLLUP_VERSION, address(depositPool), address(1)), base
    );
  }
}
