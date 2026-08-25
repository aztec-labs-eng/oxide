// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Clones} from "@oz/proxy/Clones.sol";

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {SIPABase} from "@periphery/SIPABase.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {Errors} from "@periphery/Errors.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";

contract SIPAImplementationsTest is AccountRegistryTestBase {
  bytes32 internal constant INTENT_HASH = keccak256(abi.encode(keccak256("recipient")));

  function _sipaArgs() internal returns (bytes memory) {
    return abi.encode(
      SIPABase.Args({
        intentHash: INTENT_HASH,
        recoveryAddress: makeAddr("recovery"),
        rollupVersion: ROLLUP_VERSION,
        depositPool: IDepositPool(address(depositPool)),
        depositFeeStore: address(depositFeeStore),
        resweepable: true
      })
    );
  }

  function _deployThroughRegistry(address impl) internal returns (address) {
    return registry.deploySIPAContract(
      impl, INTENT_HASH, makeAddr("recovery"), ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
    );
  }

  function test_constructorBlessesTheDepositImplementation() public view {
    address impl = registry.depositSIPAImplementation();
    assertTrue(impl != address(0));
    assertTrue(registry.isSIPAImplementation(impl));
  }

  function test_addSIPAImplementationRevertsForNonDomainOwner() public {
    address impl = address(new DepositSIPA());
    vm.prank(makeAddr("stranger"));
    vm.expectRevert(Errors.AccountRegistry__NotDomainOwner.selector);
    registry.addSIPAImplementation(impl);
  }

  function test_addSIPAImplementationRevertsOnZeroAddress() public {
    vm.prank(domainOwner);
    vm.expectRevert(Errors.AccountRegistry__ZeroSIPAImplementation.selector);
    registry.addSIPAImplementation(address(0));
  }

  function test_addSIPAImplementationBlessesAndOpensTheDeployGate() public {
    address impl = address(new DepositSIPA());
    assertFalse(registry.isSIPAImplementation(impl));

    vm.expectEmit(address(registry));
    emit AccountRegistry.SIPAImplementationAdded(impl);
    vm.prank(domainOwner);
    registry.addSIPAImplementation(impl);

    assertTrue(registry.isSIPAImplementation(impl));
    address clone = _deployThroughRegistry(impl);
    assertTrue(registry.isRegistrySIPA(clone));
  }

  function test_addSIPAImplementationIsIdempotent() public {
    address impl = registry.depositSIPAImplementation();

    vm.recordLogs();
    vm.prank(domainOwner);
    registry.addSIPAImplementation(impl);

    assertEq(vm.getRecordedLogs().length, 0, "re-adding a blessed implementation emits nothing");
    assertTrue(registry.isSIPAImplementation(impl));
  }

  function test_deployRevertsForUnblessedImplementation() public {
    address rogue = address(new DepositSIPA());
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__NotSIPAImplementation.selector, rogue));
    _deployThroughRegistry(rogue);
  }

  function test_isRegistrySIPATrueForRegistryDeployedClone() public {
    address clone = _deployThroughRegistry(registry.depositSIPAImplementation());
    assertTrue(registry.isRegistrySIPA(clone));
  }

  function test_isRegistrySIPAFalseForEOA() public {
    assertFalse(registry.isRegistrySIPA(makeAddr("eoa")));
  }

  function test_isRegistrySIPAFalseForPlainContract() public view {
    assertFalse(registry.isRegistrySIPA(address(depositFeeStore)));
  }

  function test_isRegistrySIPAFalseForForeignDeployedIdenticalClone() public {
    address registryClone = _deployThroughRegistry(registry.depositSIPAImplementation());
    address impostor =
      Clones.cloneDeterministicWithImmutableArgs(registry.depositSIPAImplementation(), _sipaArgs(), bytes32(0));

    assertEq(impostor.code, registryClone.code, "clone code must be identical");
    assertFalse(registry.isRegistrySIPA(impostor));
  }
}
