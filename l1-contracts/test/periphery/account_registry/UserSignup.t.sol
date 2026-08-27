// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DomainAuth} from "@periphery/interfaces/IAccountRegistry.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {Errors} from "@periphery/Errors.sol";

contract UserSignupTest is AccountRegistryTestBase {
  // ---------------------------------------------------------------------------
  // Happy path
  // ---------------------------------------------------------------------------

  function test_signup_storesRecordAndMappings() public {
    _signupUser(userAddr, _userFixture());

    AccountRegistry.User memory stored = registry.getUser(userAddr);
    assertEq(stored.nameHash, NAME_HASH);
    assertEq(stored.l2Address, USER_L2_ADDRESS);
    assertEq(stored.rollupVersion, ROLLUP_VERSION);
    assertEq(stored.publicKey.x, USER_PUBLIC_KEY_X);
    assertEq(stored.publicKey.y, USER_PUBLIC_KEY_Y);
    assertEq(stored.resolverOperator, resolverOperatorAddr);
    assertEq(stored.sipaResolver, address(sipaResolver)); // unset in the fixture: signup stamps the default module

    assertEq(registry.userByNameHash(NAME_HASH), userAddr);
  }

  // The granular events let the full record be reconstructed from logs alone; signup must emit one
  // per field.
  function test_signup_emitsAllCreationEvents() public {
    AccountRegistry.User memory user = _userFixture();
    DomainAuth memory domainAuth = _domainAuth(NAME_HASH, userAddr, nextDomainNonce, block.timestamp + 1 days);

    vm.expectEmit(address(registry));
    emit AccountRegistry.NameClaimed(userAddr, NAME_HASH, domainAuth.nonce, domainAuth.deadline, domainAuth.signature);
    vm.expectEmit(address(registry));
    emit AccountRegistry.UserSignup(userAddr);
    vm.expectEmit(address(registry));
    emit AccountRegistry.UserNameHashChange(userAddr, 0, NAME_HASH);
    vm.expectEmit(address(registry));
    emit AccountRegistry.UserL2AddressChange(userAddr, 0, USER_L2_ADDRESS, 0, ROLLUP_VERSION);
    vm.expectEmit(address(registry));
    emit AccountRegistry.UserPublicKeyChange(userAddr, AccountRegistry.K1Point(0, 0), user.publicKey);
    vm.expectEmit(address(registry));
    emit AccountRegistry.UserResolverOperatorChange(userAddr, address(0), resolverOperatorAddr);
    vm.expectEmit(address(registry));
    emit AccountRegistry.UserSIPAResolverChange(userAddr, address(0), address(sipaResolver));

    vm.prank(userAddr);
    registry.userSignup(user, domainAuth);
  }

  function test_signup_honorsExplicitSipaResolver() public {
    AccountRegistry.User memory user = _userFixture();
    user.sipaResolver = makeAddr("myOwnModule");

    _signupUser(userAddr, user);

    assertEq(registry.getUser(userAddr).sipaResolver, user.sipaResolver);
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
    AccountRegistry.User memory user = _userFixture();
    user.nameHash = bytes32(0);

    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyNameHash.selector);
    registry.userSignup(user, _emptyDomainAuth());
  }

  // Full coverage of the public-key constraint lives in UserUpdates.t.sol; signup shares the same validator.
  function test_signup_revertsOnOffCurvePublicKey() public {
    AccountRegistry.User memory user = _userFixture();
    user.publicKey = AccountRegistry.K1Point(5, G_Y);

    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__InvalidPublicKey.selector);
    registry.userSignup(user, _emptyDomainAuth());
  }

  // A record must always name a concrete resolution module, so signup with an unset `sipaResolver` needs a
  // default to stamp — a fresh registry with no module yet rejects it.
  function test_signup_revertsWhenNoDefaultResolverToStamp() public {
    registry = new AccountRegistry(domainOwner, accountFactory);

    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__ZeroSIPAResolver.selector);
    registry.userSignup(_userFixture(), _emptyDomainAuth());
  }

  function test_signup_revertsWhenAddressAlreadyHasRecord() public {
    _signupDefaultUser();

    // Same address signing up again with a fresh (otherwise valid) record.
    AccountRegistry.User memory user = _userFixture2();
    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__UserAlreadyExists.selector);
    registry.userSignup(user, _domainAuth(user.nameHash, userAddr, 1, block.timestamp + 1 days));
  }

  function test_signup_revertsOnDuplicateNameHash() public {
    _signupDefaultUser();

    AccountRegistry.User memory user = _userFixture2();
    user.nameHash = NAME_HASH; // already registered to userAddr
    vm.prank(userAddr2);
    vm.expectRevert(Errors.AccountRegistry__NameHashAlreadyRegistered.selector);
    registry.userSignup(user, _domainAuth(NAME_HASH, userAddr2, 1, block.timestamp + 1 days));
  }

  // ---------------------------------------------------------------------------
  // Domain-owner authorization
  // ---------------------------------------------------------------------------

  // The domain auth binds the claiming address. An authorization issued for one address cannot be
  // replayed by another (the recomputed digest uses msg.sender), so claims cannot be front-run.
  function test_signup_revertsWhenAuthBoundToDifferentAddress() public {
    AccountRegistry.User memory user = _userFixture();
    // Authorization issued for userAddr, submitted by userAddr2.
    DomainAuth memory domainAuth = _domainAuth(NAME_HASH, userAddr, 1, block.timestamp + 1 days);

    vm.prank(userAddr2);
    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    registry.userSignup(user, domainAuth);
  }

  function test_signup_revertsOnExpiredDomainAuth() public {
    DomainAuth memory domainAuth = _domainAuth(NAME_HASH, userAddr, 1, block.timestamp - 1);

    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__DomainAuthExpired.selector);
    registry.userSignup(_userFixture(), domainAuth);
  }

  function test_signup_revertsOnReusedDomainNonce() public {
    uint256 nonce = 7;
    vm.prank(userAddr);
    registry.userSignup(_userFixture(), _domainAuth(NAME_HASH, userAddr, nonce, block.timestamp + 1 days));

    // A second signup whose domain auth re-uses the same (global) nonce is rejected.
    AccountRegistry.User memory user2 = _userFixture2();
    vm.prank(userAddr2);
    vm.expectRevert(Errors.AccountRegistry__DomainNonceAlreadyUsed.selector);
    registry.userSignup(user2, _domainAuth(NAME_HASH_2, userAddr2, nonce, block.timestamp + 1 days));
  }

  function test_signup_revertsOnDomainAuthFromWrongSigner() public {
    (, uint256 malloryKey) = makeAddrAndKey("mallory");
    DomainAuth memory domainAuth = _domainAuthSignedBy(malloryKey, NAME_HASH, userAddr, 1, block.timestamp + 1 days);

    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    registry.userSignup(_userFixture(), domainAuth);
  }

  function test_signup_revertsOnDomainAuthForDifferentNameHash() public {
    // Domain auth is for NAME_HASH_2, but the record claims NAME_HASH.
    DomainAuth memory domainAuth = _domainAuth(NAME_HASH_2, userAddr, 1, block.timestamp + 1 days);

    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    registry.userSignup(_userFixture(), domainAuth);
  }
}
