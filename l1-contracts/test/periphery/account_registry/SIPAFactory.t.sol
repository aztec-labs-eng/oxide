// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "@periphery/SIPABase.sol";
import {Errors} from "@periphery/Errors.sol";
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
    // Deploy is gated to blessed implementations, so use the registry's own deposit impl.
    address impl = registry.depositSIPAImplementation();

    address predicted =
      registry.predictSIPA(impl, intentHash, recoveryAddress, rollupVersion, pool, feeStore, resweepable);
    address deployed =
      registry.deploySIPAContract(impl, intentHash, recoveryAddress, rollupVersion, pool, feeStore, resweepable);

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
    address impl = registry.depositSIPAImplementation();
    bytes32 intentHash = keccak256("intent");
    address recovery = makeAddr("recovery");

    registry.deploySIPAContract(
      impl, intentHash, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
    );

    vm.expectRevert();
    registry.deploySIPAContract(
      impl, intentHash, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
    );
  }

  // Only a blessed implementation may be cloned here — the gate the deposit-subsidy farm protection relies on.
  function test_deployUnblessedImplementationReverts() public {
    address rogue = makeAddr("rogueImplementation");
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__NotSIPAImplementation.selector, rogue));
    registry.deploySIPAContract(
      rogue,
      keccak256("intent"),
      makeAddr("recovery"),
      ROLLUP_VERSION,
      address(depositPool),
      address(depositFeeStore),
      true
    );
  }

  // Every immutable arg — the implementation included — feeds the init-code hash, so changing any one moves the
  // address.
  function test_eachParamChangesAddress() public {
    address impl = registry.depositSIPAImplementation();
    bytes32 intentHash = keccak256("intent");
    address recovery = makeAddr("recovery");
    address base = registry.predictSIPA(
      impl, intentHash, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
    );

    // The implementation is the intent type, so a registration SIPA and a deposit SIPA for otherwise identical params
    // resolve to different addresses.
    assertNotEq(
      registry.predictSIPA(
        registry.registrationSIPAImplementation(),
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
      registry.predictSIPA(
        impl, keccak256("other"), recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
      ),
      base
    );
    assertNotEq(
      registry.predictSIPA(
        impl, intentHash, address(1), ROLLUP_VERSION, address(depositPool), address(depositFeeStore), true
      ),
      base
    );
    assertNotEq(
      registry.predictSIPA(
        impl, intentHash, recovery, ROLLUP_VERSION + 1, address(depositPool), address(depositFeeStore), true
      ),
      base
    );
    assertNotEq(
      registry.predictSIPA(impl, intentHash, recovery, ROLLUP_VERSION, address(1), address(depositFeeStore), true), base
    );
    assertNotEq(
      registry.predictSIPA(impl, intentHash, recovery, ROLLUP_VERSION, address(depositPool), address(1), true), base
    );
    assertNotEq(
      registry.predictSIPA(
        impl, intentHash, recovery, ROLLUP_VERSION, address(depositPool), address(depositFeeStore), false
      ),
      base
    );
  }
}
