// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "@periphery/SIPABase.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {SIPAFactory} from "@periphery/SIPAFactory.sol";
import {IDepositPool} from "@periphery/interfaces/IDepositPool.sol";
import {Errors} from "@periphery/Errors.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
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

  // Deployment is ungated, but a clone of an unblessed implementation never authenticates as a SIPA — the gate the
  // deposit-subsidy farm protection relies on.
  function test_rejectsCloneOfUnaddedImplementation() public {
    // Byte-identical to the blessed deposit impl but at a different, unblessed address — the strongest impostor.
    address rogue = address(new DepositSIPA());
    assertFalse(sipaFactory.isSIPA(_deploy(rogue, "intent")));
    assertFalse(sipaFactory.isSIPAImplementation(rogue));
  }

  function test_acceptsBothConstructionIntents() public {
    assertTrue(sipaFactory.isSIPA(_deploy(sipaFactory.depositSIPAImplementation(), "deposit")));
    assertTrue(sipaFactory.isSIPA(_deploy(sipaFactory.registrationSIPAImplementation(), "registration")));
  }

  function test_rejectsEOAAndCodelessAddresses() public {
    assertFalse(sipaFactory.isSIPA(makeAddr("eoa")));
    assertFalse(sipaFactory.isSIPA(address(0)));
  }

  // An impostor picks its own code but not its own address: the same implementation and args from another deployer
  // land somewhere the factory would never have deployed.
  function test_rejectsIdenticalCloneFromAnotherDeployer() public {
    address impl = sipaFactory.depositSIPAImplementation();
    address impostor = Clones.cloneDeterministicWithImmutableArgs(impl, _args(keccak256("intent")), bytes32(0));

    assertEq(impostor.code, _deploy(impl, "intent").code, "clone code must be identical");
    assertFalse(sipaFactory.isSIPA(impostor));
  }

  // ─── blessing a later intent ───

  function test_acceptsCloneOfLaterImplementation() public {
    address later = address(new DepositSIPA());
    vm.expectEmit(address(sipaFactory));
    emit SIPAFactory.SIPAImplementationAdded(later);
    vm.prank(factoryOwner);
    sipaFactory.addSIPAImplementation(later);

    assertTrue(sipaFactory.isSIPAImplementation(later));
    assertTrue(sipaFactory.isSIPA(_deploy(later, "intent")));
  }

  // The append-only guarantee: an address the factory has already handed out stays sweepable however many intents
  // arrive after it. Nothing in the contract clears an entry.
  function test_implementationSetIsAppendOnly() public {
    address original = sipaFactory.depositSIPAImplementation();
    address inFlight = _deploy(original, "in-flight");

    address later = address(new DepositSIPA());
    vm.prank(factoryOwner);
    sipaFactory.addSIPAImplementation(later);
    address laterClone = _deploy(later, "later");

    address nextOwner = makeAddr("nextFactoryOwner");
    address latest = address(new DepositSIPA());
    vm.prank(factoryOwner);
    sipaFactory.transferOwnership(nextOwner);
    vm.prank(nextOwner);
    sipaFactory.addSIPAImplementation(latest);

    assertTrue(sipaFactory.isSIPAImplementation(original));
    assertTrue(sipaFactory.isSIPAImplementation(later));
    assertTrue(sipaFactory.isSIPA(inFlight));
    assertTrue(sipaFactory.isSIPA(laterClone));
  }

  function test_addImplementationRevertsForZero() public {
    vm.expectRevert(Errors.SIPAFactory__ZeroImplementation.selector);
    vm.prank(factoryOwner);
    sipaFactory.addSIPAImplementation(address(0));
  }

  function test_addImplementationRevertsForDuplicate() public {
    address impl = sipaFactory.depositSIPAImplementation();
    vm.expectRevert(abi.encodeWithSelector(Errors.SIPAFactory__ImplementationAlreadyAdded.selector, impl));
    vm.prank(factoryOwner);
    sipaFactory.addSIPAImplementation(impl);
  }

  function test_addImplementationRevertsForNonOwner() public {
    address impl = address(new DepositSIPA());
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, registryOwner));
    vm.prank(registryOwner);
    sipaFactory.addSIPAImplementation(impl);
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

  /// @dev A factory-deployed clone of `impl` for `intent`; every other arg is the suite's fixture.
  function _deploy(address impl, string memory intent) internal returns (address) {
    return sipaFactory.deploySIPA(
      impl,
      keccak256(bytes(intent)),
      makeAddr("recovery"),
      ROLLUP_VERSION,
      address(depositPool),
      address(depositFeeStore),
      true
    );
  }

  /// @dev The immutable-args blob `_deploy` produces, for building a clone outside the factory.
  function _args(bytes32 intentHash) internal returns (bytes memory) {
    return abi.encode(
      SIPABase.Args({
        intentHash: intentHash,
        recoveryAddress: makeAddr("recovery"),
        rollupVersion: ROLLUP_VERSION,
        depositPool: IDepositPool(address(depositPool)),
        depositFeeStore: address(depositFeeStore),
        resweepable: true
      })
    );
  }
}
