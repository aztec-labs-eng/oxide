// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Registry} from "@periphery/Registry.sol";
import {RegistryTestBase} from "./RegistryTestBase.sol";
import {Errors} from "@periphery/Errors.sol";

contract UserSignupTest is RegistryTestBase {
  // ---------------------------------------------------------------------------
  // Happy path
  // ---------------------------------------------------------------------------

  function test_signup_storesRecordAndMappings() public {
    _signupUser(userAddr, _userFixture());

    Registry.User memory stored = registry.getUser(userAddr);
    assertEq(stored.nameHash, NAME_HASH);
    assertEq(stored.l2Address, USER_L2_ADDRESS);
    assertEq(stored.rollupVersion, ROLLUP_VERSION);
    assertEq(stored.stealthPublicKey.x, USER_STEALTH_X);
    assertEq(stored.stealthPublicKey.y, USER_STEALTH_Y);
    assertEq(stored.resolver, resolverAddr);

    assertEq(registry.userByNameHash(NAME_HASH), userAddr);
  }

  // The granular events let the full record be reconstructed from logs alone; signup must emit one
  // per field.
  function test_signup_emitsAllCreationEvents() public {
    Registry.User memory user = _userFixture();

    vm.expectEmit(address(registry));
    emit Registry.UserSignup(userAddr);
    vm.expectEmit(address(registry));
    emit Registry.UserNameHashChange(userAddr, 0, NAME_HASH);
    vm.expectEmit(address(registry));
    emit Registry.UserL2AddressChange(userAddr, 0, USER_L2_ADDRESS, 0, ROLLUP_VERSION);
    vm.expectEmit(address(registry));
    emit Registry.UserStealthPublicKeyChange(userAddr, Registry.K1Point(0, 0), user.stealthPublicKey);
    vm.expectEmit(address(registry));
    emit Registry.UserResolverChange(userAddr, address(0), resolverAddr);

    _signupUser(userAddr, user);
  }

  function test_signup_burnsDomainOwnerNonce() public {
    uint256 nonce = 42;
    assertFalse(registry.usedDomainOwnerNonces(nonce));

    vm.prank(userAddr);
    registry.userSignup(_userFixture(), _domainAuth(NAME_HASH, userAddr, nonce, block.timestamp + 1 days));

    assertTrue(registry.usedDomainOwnerNonces(nonce));
  }

  // ---------------------------------------------------------------------------
  // Input validation
  // ---------------------------------------------------------------------------

  function test_signup_revertsOnEmptyNameHash() public {
    Registry.User memory user = _userFixture();
    user.nameHash = bytes32(0);

    vm.prank(userAddr);
    vm.expectRevert(Errors.Registry__EmptyNameHash.selector);
    registry.userSignup(user, _emptyDomainAuth());
  }

  function test_signup_revertsWhenAddressAlreadyHasRecord() public {
    _signupDefaultUser();

    // Same address signing up again with a fresh (otherwise valid) record.
    Registry.User memory user = _userFixture2();
    vm.prank(userAddr);
    vm.expectRevert(Errors.Registry__UserAlreadyExists.selector);
    registry.userSignup(user, _domainAuth(user.nameHash, userAddr, 1, block.timestamp + 1 days));
  }

  function test_signup_revertsOnDuplicateNameHash() public {
    _signupDefaultUser();

    Registry.User memory user = _userFixture2();
    user.nameHash = NAME_HASH; // already registered to userAddr
    vm.prank(userAddr2);
    vm.expectRevert(Errors.Registry__NameHashAlreadyRegistered.selector);
    registry.userSignup(user, _domainAuth(NAME_HASH, userAddr2, 1, block.timestamp + 1 days));
  }

  // ---------------------------------------------------------------------------
  // Domain-owner authorization
  // ---------------------------------------------------------------------------

  // The domain auth binds the claiming address. An authorization issued for one address cannot be
  // replayed by another (the recomputed digest uses msg.sender), so claims cannot be front-run.
  function test_signup_revertsWhenAuthBoundToDifferentAddress() public {
    Registry.User memory user = _userFixture();
    // Authorization issued for userAddr, submitted by userAddr2.
    Registry.DomainAuth memory domainAuth = _domainAuth(NAME_HASH, userAddr, 1, block.timestamp + 1 days);

    vm.prank(userAddr2);
    vm.expectRevert(Errors.Registry__InvalidDomainSignature.selector);
    registry.userSignup(user, domainAuth);
  }

  function test_signup_revertsOnExpiredDomainAuth() public {
    Registry.DomainAuth memory domainAuth = _domainAuth(NAME_HASH, userAddr, 1, block.timestamp - 1);

    vm.prank(userAddr);
    vm.expectRevert(Errors.Registry__DomainAuthExpired.selector);
    registry.userSignup(_userFixture(), domainAuth);
  }

  function test_signup_revertsOnReusedDomainNonce() public {
    uint256 nonce = 7;
    vm.prank(userAddr);
    registry.userSignup(_userFixture(), _domainAuth(NAME_HASH, userAddr, nonce, block.timestamp + 1 days));

    // A second signup whose domain auth re-uses the same (global) nonce is rejected.
    Registry.User memory user2 = _userFixture2();
    vm.prank(userAddr2);
    vm.expectRevert(Errors.Registry__DomainNonceAlreadyUsed.selector);
    registry.userSignup(user2, _domainAuth(NAME_HASH_2, userAddr2, nonce, block.timestamp + 1 days));
  }

  function test_signup_revertsOnDomainAuthFromWrongSigner() public {
    (, uint256 malloryKey) = makeAddrAndKey("mallory");
    Registry.DomainAuth memory domainAuth =
      _domainAuthSignedBy(malloryKey, NAME_HASH, userAddr, 1, block.timestamp + 1 days);

    vm.prank(userAddr);
    vm.expectRevert(Errors.Registry__InvalidDomainSignature.selector);
    registry.userSignup(_userFixture(), domainAuth);
  }

  function test_signup_revertsOnDomainAuthForDifferentNameHash() public {
    // Domain auth is for NAME_HASH_2, but the record claims NAME_HASH.
    Registry.DomainAuth memory domainAuth = _domainAuth(NAME_HASH_2, userAddr, 1, block.timestamp + 1 days);

    vm.prank(userAddr);
    vm.expectRevert(Errors.Registry__InvalidDomainSignature.selector);
    registry.userSignup(_userFixture(), domainAuth);
  }
}
