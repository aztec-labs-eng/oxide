// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {SIPAV1ResolutionProfile} from "@periphery/SIPAV1ResolutionProfile.sol";
import {DomainAuth, OpaqueRecord, UserIdentity} from "@periphery/interfaces/IAccountRegistry.sol";
import {Errors} from "@periphery/Errors.sol";

contract RegisterUserTest is AccountRegistryTestBase {
  function test_registerUserStoresIdentityAndOpaqueProfile() public {
    SIPAV1ResolutionProfile.UserRecord memory user = _userFixture();
    _registerUser(userAddr, NAME_HASH, user);

    UserIdentity memory identity = registry.getUser(userAddr);
    OpaqueRecord memory record = registry.getUserProfileRecord(userAddr, profileId);
    assertEq(identity.nameHash, NAME_HASH);
    assertEq(identity.activeProfileId, profileId);
    assertEq(record.revision, 1);
    assertEq(record.data, abi.encode(user));
    assertEq(registry.userByNameHash(NAME_HASH), userAddr);
  }

  function test_registerUserRejectsWrongCaller() public {
    DomainAuth memory auth = _domainAuth(NAME_HASH, userAddr, nextDomainNonce++, block.timestamp + 1 days);
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__CallerNotRegistrationController.selector, userAddr));
    vm.prank(userAddr);
    registry.registerUser(_recordData(userAddr, NAME_HASH, profileId, _userFixture()), auth);
  }

  function test_registerUserRejectsMissingOperatorProfile() public {
    SIPAV1ResolutionProfile.UserRecord memory user = _userFixture();
    address missing = makeAddr("missingOperator");
    user.resolverOperator = missing;
    DomainAuth memory auth = _domainAuth(NAME_HASH, userAddr, nextDomainNonce++, block.timestamp + 1 days);
    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__OperatorProfileNotFound.selector, missing, profileId)
    );
    vm.prank(registrationControllerAddr);
    registry.registerUser(_recordData(userAddr, NAME_HASH, profileId, user), auth);
  }

  function test_registerUserRejectsInvalidProfileData() public {
    SIPAV1ResolutionProfile.UserRecord memory user = _userFixture();
    user.publicKey.x = 0;
    DomainAuth memory auth = _domainAuth(NAME_HASH, userAddr, nextDomainNonce++, block.timestamp + 1 days);
    vm.expectRevert(Errors.AccountRegistry__ProfileCallFailed.selector);
    vm.prank(registrationControllerAddr);
    registry.registerUser(_recordData(userAddr, NAME_HASH, profileId, user), auth);
  }

  function test_registerUserRejectsExpiredDomainAuth() public {
    DomainAuth memory auth = _domainAuth(NAME_HASH, userAddr, nextDomainNonce++, block.timestamp - 1);
    vm.expectRevert(Errors.AccountRegistry__DomainAuthExpired.selector);
    vm.prank(registrationControllerAddr);
    registry.registerUser(_recordData(userAddr, NAME_HASH, profileId, _userFixture()), auth);
  }

  function test_registerUserBurnsDomainNonce() public {
    uint256 nonce = nextDomainNonce++;
    DomainAuth memory first = _domainAuth(NAME_HASH, userAddr, nonce, block.timestamp + 1 days);
    vm.prank(registrationControllerAddr);
    registry.registerUser(_recordData(userAddr, NAME_HASH, profileId, _userFixture()), first);
    DomainAuth memory reused = _domainAuth(NAME_HASH_2, userAddr2, nonce, block.timestamp + 1 days);
    vm.expectRevert(Errors.AccountRegistry__DomainNonceAlreadyUsed.selector);
    vm.prank(registrationControllerAddr);
    registry.registerUser(_recordData(userAddr2, NAME_HASH_2, profileId, _userFixture2()), reused);
  }

  function test_registerUserRejectsDuplicateName() public {
    _registerDefaultUser();
    DomainAuth memory auth = _domainAuth(NAME_HASH, userAddr2, nextDomainNonce++, block.timestamp + 1 days);
    vm.expectRevert(Errors.AccountRegistry__NameHashAlreadyRegistered.selector);
    vm.prank(registrationControllerAddr);
    registry.registerUser(_recordData(userAddr2, NAME_HASH, profileId, _userFixture2()), auth);
  }
}
