// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {MockResolutionProfile} from "./mocks/MockResolutionProfile.sol";
import {ProfileDefinition, SIPAImplementation} from "@periphery/interfaces/IAccountRegistry.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Errors} from "@periphery/Errors.sol";

contract AccountRegistryConfigurationTest is AccountRegistryTestBase {
  function test_constructorAndConfiguration() public view {
    assertEq(registry.owner(), registryOwner);
    assertEq(registry.domainOwner(), domainOwner);
    assertEq(registry.resolverRouter(), address(router));
    assertEq(registry.recommendedProfileId(), profileId);

    ProfileDefinition memory stored = registry.getProfile(profileId);
    assertEq(stored.module, address(profile));
    assertEq(stored.moduleCodeHash, address(profile).codehash);
    assertTrue(stored.resolutionEnabled);
  }

  function test_registerProfileIsAppendOnly() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__ProfileAlreadyRegistered.selector, profileId));
    vm.prank(registryOwner);
    registry.registerProfile(profileId, _profileDefinition(address(profile), true));
  }

  function test_profileCanBeDisabledWithoutChangingItsDefinition() public {
    vm.prank(registryOwner);
    registry.setProfileResolutionEnabled(profileId, false);

    ProfileDefinition memory stored = registry.getProfile(profileId);
    assertEq(stored.module, address(profile));
    assertFalse(stored.resolutionEnabled);
  }

  function test_registerProfileRejectsMismatchedId() public {
    MockResolutionProfile other = new MockResolutionProfile();
    bytes32 wrongId = keccak256("wrong");
    vm.expectRevert(Errors.AccountRegistry__ProfileIdMismatch.selector);
    vm.prank(registryOwner);
    registry.registerProfile(wrongId, _profileDefinition(address(other), true));
  }

  function test_profileValidatorMustReturnExpectedMagic() public {
    MockResolutionProfile other = new MockResolutionProfile();
    bytes32 otherId = other.profileId();
    vm.prank(registryOwner);
    registry.registerProfile(otherId, _profileDefinition(address(other), true));
    other.setReturnWrongMagic(true);

    vm.expectRevert(Errors.AccountRegistry__InvalidOperatorProfileRecord.selector);
    vm.prank(resolverOperatorAddr);
    registry.setOperatorProfile(otherId, hex"");
  }

  function test_profileRecordLimitIsEnforcedBeforeValidation() public {
    bytes memory oversized = new bytes(2561);
    vm.expectRevert(Errors.AccountRegistry__ProfileRecordTooLarge.selector);
    vm.prank(resolverOperatorAddr);
    registry.setOperatorProfile(profileId, oversized);
  }

  function test_ownerControlsCatalog() public {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, userAddr));
    vm.prank(userAddr);
    registry.setProfileResolutionEnabled(profileId, false);
  }

  function test_sipaImplementationCatalogPinsFactoryAndCodeHash() public view {
    address implementation = sipaFactory.depositSIPAImplementation();
    SIPAImplementation memory entry = registry.getSIPAImplementation(implementation);
    assertEq(entry.factory, address(sipaFactory));
    assertEq(entry.implementationCodeHash, implementation.codehash);
    assertTrue(entry.enabled);
  }

  function test_sipaImplementationCanBeDisabled() public {
    address implementation = sipaFactory.depositSIPAImplementation();
    vm.prank(registryOwner);
    registry.setSIPAImplementationEnabled(implementation, false);
    assertFalse(registry.getSIPAImplementation(implementation).enabled);
  }

  function test_domainOwnerRotationInvalidatesOldSigner() public {
    (address newDomainOwner,) = makeAddrAndKey("newDomainOwner");
    vm.prank(registryOwner);
    registry.updateDomainOwner(newDomainOwner);

    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    vm.prank(registrationControllerAddr);
    registry.registerUser(
      _recordData(userAddr, NAME_HASH, profileId, _userFixture()),
      _domainAuth(NAME_HASH, userAddr, nextDomainNonce++, block.timestamp + 1 days)
    );
  }
}
