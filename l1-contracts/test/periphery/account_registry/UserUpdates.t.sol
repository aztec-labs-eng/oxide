// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {MockResolutionProfile} from "./mocks/MockResolutionProfile.sol";
import {SIPAV1ResolutionProfile} from "@periphery/SIPAV1ResolutionProfile.sol";
import {OpaqueRecord, ProfileDefinition} from "@periphery/interfaces/IAccountRegistry.sol";
import {Errors} from "@periphery/Errors.sol";

contract UserProfileUpdatesTest is AccountRegistryTestBase {
  function setUp() public override {
    super.setUp();
    _registerDefaultUser();
  }

  function test_setUserProfileReplacesBlobAndIncrementsRevision() public {
    bytes memory data = abi.encode(_userFixture2());
    vm.prank(userAddr);
    registry.setUserProfile(profileId, data);

    OpaqueRecord memory record = registry.getUserProfileRecord(userAddr, profileId);
    assertEq(record.revision, 2);
    assertEq(record.data, data);
  }

  function test_setUserProfileRejectsUnknownUser() public {
    vm.expectRevert(Errors.AccountRegistry__UserNotFound.selector);
    vm.prank(userAddr2);
    registry.setUserProfile(profileId, abi.encode(_userFixture2()));
  }

  function test_setUserProfilePreservesActiveOperatorInvariant() public {
    SIPAV1ResolutionProfile.UserRecord memory user = _userFixture();
    address missing = makeAddr("missingOperator");
    user.resolverOperator = missing;
    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__OperatorProfileNotFound.selector, missing, profileId)
    );
    vm.prank(userAddr);
    registry.setUserProfile(profileId, abi.encode(user));
  }

  function test_setAndActivateUserProfileChangesActiveProfile() public {
    MockResolutionProfile other = new MockResolutionProfile();
    bytes32 otherId = other.profileId();
    ProfileDefinition memory definition = _profileDefinition(address(other), true);
    vm.prank(registryOwner);
    registry.registerProfile(otherId, definition);
    vm.prank(resolverOperatorAddr);
    registry.setOperatorProfile(otherId, hex"");

    vm.prank(userAddr);
    registry.setAndActivateUserProfile(otherId, abi.encode(resolverOperatorAddr));

    assertEq(registry.getUser(userAddr).activeProfileId, otherId);
    assertEq(registry.getUserProfileRecord(userAddr, otherId).revision, 1);
  }

  function test_activateUserProfileRejectsDisabledProfile() public {
    vm.prank(registryOwner);
    registry.setProfileResolutionEnabled(profileId, false);
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__ProfileResolutionDisabled.selector, profileId));
    vm.prank(userAddr);
    registry.activateUserProfile(profileId);
  }

  function test_updateUserNameMovesReverseIndex() public {
    vm.prank(userAddr);
    registry.updateUserNameHash(
      NAME_HASH_2, _domainAuth(NAME_HASH_2, userAddr, nextDomainNonce++, block.timestamp + 1 days)
    );
    assertEq(registry.userByNameHash(NAME_HASH), address(0));
    assertEq(registry.userByNameHash(NAME_HASH_2), userAddr);
  }
}
