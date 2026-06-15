// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {WebAuthn} from "@oz5/utils/cryptography/WebAuthn.sol";

import {Registry} from "../../src/registry/Registry.sol";
import {RegistryTestBase} from "./RegistryTestBase.sol";

contract UserSignupTest is RegistryTestBase {
  // ---------------------------------------------------------------------------
  // Happy path
  // ---------------------------------------------------------------------------

  function test_signup_storesRecordAndMappings() public {
    Registry.User memory user = _userFixture();
    _signupUser(USER_ID, user, p256Key1);

    Registry.User memory stored = registry.getUser(USER_ID);
    assertEq(stored.nameHash, NAME_HASH);
    assertEq(stored.l2Address, USER_L2_ADDRESS);
    assertEq(stored.rollupVersion, ROLLUP_VERSION);
    assertEq(stored.stealthPublicKey.x, USER_STEALTH_X);
    assertEq(stored.stealthPublicKey.y, USER_STEALTH_Y);
    assertEq(stored.resolver, resolverAddr);
    assertEq(stored.authKeys.length, 1);
    assertEq(stored.authKeys[0].key.x, authKey1.x);
    assertEq(stored.authKeys[0].key.y, authKey1.y);
    assertEq(stored.authKeys[0].metadata, "passkey:alice");

    assertEq(registry.userIdentifiers(NAME_HASH), USER_ID);
  }

  // The granular events let the full record be reconstructed from logs alone; signup must emit one
  // per field, plus one UserAuthKeyAdded per key.
  function test_signup_emitsAllCreationEvents() public {
    Registry.User memory user = _userFixture();
    user.authKeys = new Registry.AuthKey[](2);
    user.authKeys[0] = Registry.AuthKey({key: authKey1, metadata: "passkey:alice"});
    user.authKeys[1] = Registry.AuthKey({key: authKey3, metadata: "passkey:backup"});

    vm.expectEmit(address(registry));
    emit Registry.UserSignup(USER_ID);
    vm.expectEmit(address(registry));
    emit Registry.UserNameHashChange(USER_ID, 0, NAME_HASH);
    vm.expectEmit(address(registry));
    emit Registry.UserL2AddressChange(USER_ID, 0, USER_L2_ADDRESS, 0, ROLLUP_VERSION);
    vm.expectEmit(address(registry));
    emit Registry.UserStealthPublicKeyChange(USER_ID, Registry.K1Point(0, 0), user.stealthPublicKey);
    vm.expectEmit(address(registry));
    emit Registry.UserResolverChange(USER_ID, address(0), resolverAddr);
    vm.expectEmit(address(registry));
    emit Registry.UserAuthKeyAdded(USER_ID, 0, user.authKeys[0]);
    vm.expectEmit(address(registry));
    emit Registry.UserAuthKeyAdded(USER_ID, 1, user.authKeys[1]);

    _signupUser(USER_ID, user, p256Key1);
  }

  function test_signup_burnsDomainOwnerNonce() public {
    Registry.User memory user = _userFixture();
    uint256 deadline = block.timestamp + 1 days;
    uint256 nonce = 42;
    assertFalse(registry.usedDomainOwnerNonces(nonce));

    WebAuthn.WebAuthnAuth memory auth = _webAuthnSign(p256Key1, _signupChallenge(USER_ID, user, deadline));
    registry.userSignup(USER_ID, user, deadline, auth, _domainAuth(NAME_HASH, authKey1, nonce, deadline));

    assertTrue(registry.usedDomainOwnerNonces(nonce));
  }

  // Authorization is purely signature-based: any relayer may submit the transaction.
  function test_signup_submittableByAnyAddress() public {
    Registry.User memory user = _userFixture();
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _webAuthnSign(p256Key1, _signupChallenge(USER_ID, user, deadline));
    Registry.DomainAuth memory domainAuth = _domainAuth(NAME_HASH, authKey1, 1, deadline);

    vm.prank(makeAddr("randomRelayer"));
    registry.userSignup(USER_ID, user, deadline, auth, domainAuth);

    assertEq(registry.getUser(USER_ID).nameHash, NAME_HASH);
  }

  // ---------------------------------------------------------------------------
  // Input validation
  // ---------------------------------------------------------------------------

  function test_signup_revertsOnEmptyNameHash() public {
    Registry.User memory user = _userFixture();
    user.nameHash = bytes32(0);

    vm.expectRevert(Registry.EmptyNameHash.selector);
    registry.userSignup(USER_ID, user, block.timestamp + 1 days, _emptyWebAuthnAuth(), _emptyDomainAuth());
  }

  function test_signup_revertsOnEmptyUserIdentifier() public {
    vm.expectRevert(Registry.EmptyUserIdentifier.selector);
    registry.userSignup(bytes32(0), _userFixture(), block.timestamp + 1 days, _emptyWebAuthnAuth(), _emptyDomainAuth());
  }

  function test_signup_revertsOnEmptyAuthKeys() public {
    Registry.User memory user = _userFixture();
    user.authKeys = new Registry.AuthKey[](0);

    vm.expectRevert(Registry.EmptyAuthKeys.selector);
    registry.userSignup(USER_ID, user, block.timestamp + 1 days, _emptyWebAuthnAuth(), _emptyDomainAuth());
  }

  function test_signup_revertsOnDuplicateUserIdentifier() public {
    _signupDefaultUser();

    // Same identifier, different (otherwise valid) record.
    Registry.User memory user = _userFixture2();
    vm.expectRevert(Registry.UserAlreadyExists.selector);
    registry.userSignup(USER_ID, user, block.timestamp + 1 days, _emptyWebAuthnAuth(), _emptyDomainAuth());
  }

  function test_signup_revertsOnDuplicateNameHash() public {
    _signupDefaultUser();

    Registry.User memory user = _userFixture2();
    user.nameHash = NAME_HASH; // already registered to USER_ID
    vm.expectRevert(Registry.NameHashAlreadyRegistered.selector);
    registry.userSignup(USER_ID_2, user, block.timestamp + 1 days, _emptyWebAuthnAuth(), _emptyDomainAuth());
  }

  function test_signup_revertsOnExpiredDeadline() public {
    vm.expectRevert(Registry.AuthExpired.selector);
    registry.userSignup(USER_ID, _userFixture(), block.timestamp - 1, _emptyWebAuthnAuth(), _emptyDomainAuth());
  }

  // ---------------------------------------------------------------------------
  // WebAuthn authorization
  // ---------------------------------------------------------------------------

  // The assertion must come from authKeys[0]; a valid assertion from any other key fails.
  function test_signup_revertsOnWebAuthnFromWrongKey() public {
    Registry.User memory user = _userFixture();
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _webAuthnSign(p256Key2, _signupChallenge(USER_ID, user, deadline));

    vm.expectRevert(Registry.InvalidSignature.selector);
    registry.userSignup(USER_ID, user, deadline, auth, _domainAuth(NAME_HASH, authKey1, 1, deadline));
  }

  // The challenge binds every argument; submitting any field other than what was signed must fail.
  function test_signup_revertsOnTamperedDeadline() public {
    Registry.User memory user = _userFixture();
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _webAuthnSign(p256Key1, _signupChallenge(USER_ID, user, deadline));

    vm.expectRevert(Registry.InvalidSignature.selector);
    registry.userSignup(USER_ID, user, deadline + 1, auth, _domainAuth(NAME_HASH, authKey1, 1, deadline + 1));
  }

  function test_signup_revertsOnTamperedUserIdentifier() public {
    Registry.User memory user = _userFixture();
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _webAuthnSign(p256Key1, _signupChallenge(USER_ID, user, deadline));

    vm.expectRevert(Registry.InvalidSignature.selector);
    registry.userSignup(USER_ID_2, user, deadline, auth, _domainAuth(NAME_HASH, authKey1, 1, deadline));
  }

  function test_signup_revertsOnTamperedRecordField() public {
    Registry.User memory user = _userFixture();
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _webAuthnSign(p256Key1, _signupChallenge(USER_ID, user, deadline));

    user.l2Address = keccak256("attacker-l2-address");
    vm.expectRevert(Registry.InvalidSignature.selector);
    registry.userSignup(USER_ID, user, deadline, auth, _domainAuth(NAME_HASH, authKey1, 1, deadline));
  }

  // ---------------------------------------------------------------------------
  // Domain-owner authorization
  // ---------------------------------------------------------------------------

  function test_signup_revertsOnExpiredDomainAuth() public {
    Registry.User memory user = _userFixture();
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _webAuthnSign(p256Key1, _signupChallenge(USER_ID, user, deadline));
    // The signup deadline is live but the domain owner's authorization has lapsed.
    Registry.DomainAuth memory domainAuth = _domainAuth(NAME_HASH, authKey1, 1, block.timestamp - 1);

    vm.expectRevert(Registry.DomainAuthExpired.selector);
    registry.userSignup(USER_ID, user, deadline, auth, domainAuth);
  }

  function test_signup_revertsOnReusedDomainNonce() public {
    uint256 nonce = 7;
    Registry.User memory user = _userFixture();
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _webAuthnSign(p256Key1, _signupChallenge(USER_ID, user, deadline));
    registry.userSignup(USER_ID, user, deadline, auth, _domainAuth(NAME_HASH, authKey1, nonce, deadline));

    // A second signup whose domain auth re-uses the same (global) nonce is rejected.
    Registry.User memory user2 = _userFixture2();
    WebAuthn.WebAuthnAuth memory auth2 = _webAuthnSign(p256Key2, _signupChallenge(USER_ID_2, user2, deadline));
    Registry.DomainAuth memory domainAuth2 = _domainAuth(NAME_HASH_2, authKey2, nonce, deadline);

    vm.expectRevert(Registry.DomainNonceAlreadyUsed.selector);
    registry.userSignup(USER_ID_2, user2, deadline, auth2, domainAuth2);
  }

  function test_signup_revertsOnDomainAuthFromWrongSigner() public {
    Registry.User memory user = _userFixture();
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _webAuthnSign(p256Key1, _signupChallenge(USER_ID, user, deadline));
    (, uint256 mallorykey) = makeAddrAndKey("mallory");
    Registry.DomainAuth memory domainAuth = _domainAuthSignedBy(mallorykey, NAME_HASH, authKey1, 1, deadline);

    vm.expectRevert(Registry.InvalidDomainSignature.selector);
    registry.userSignup(USER_ID, user, deadline, auth, domainAuth);
  }

  // The domain owner authorizes a (nameHash, key) pair; an authorization issued for a different
  // key cannot be used to claim the name, so signups cannot be front-run with a stolen auth.
  function test_signup_revertsOnDomainAuthForDifferentKey() public {
    Registry.User memory user = _userFixture();
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _webAuthnSign(p256Key1, _signupChallenge(USER_ID, user, deadline));
    Registry.DomainAuth memory domainAuth = _domainAuth(NAME_HASH, authKey2, 1, deadline);

    vm.expectRevert(Registry.InvalidDomainSignature.selector);
    registry.userSignup(USER_ID, user, deadline, auth, domainAuth);
  }

  function test_signup_revertsOnDomainAuthForDifferentNameHash() public {
    Registry.User memory user = _userFixture();
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _webAuthnSign(p256Key1, _signupChallenge(USER_ID, user, deadline));
    Registry.DomainAuth memory domainAuth = _domainAuth(NAME_HASH_2, authKey1, 1, deadline);

    vm.expectRevert(Registry.InvalidDomainSignature.selector);
    registry.userSignup(USER_ID, user, deadline, auth, domainAuth);
  }
}
