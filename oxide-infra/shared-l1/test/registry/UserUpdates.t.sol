// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Vm} from "forge-std/Vm.sol";
import {WebAuthn} from "@oz5/utils/cryptography/WebAuthn.sol";

import {Registry} from "../../src/registry/Registry.sol";
import {RegistryTestBase} from "./RegistryTestBase.sol";

contract UserUpdatesTest is RegistryTestBase {
  function setUp() public override {
    super.setUp();
    _signupDefaultUser();
  }

  // ---------------------------------------------------------------------------
  // Operation helpers: sign with the user's key over the same operation hash the
  // Registry derives (selector ++ old values ++ new values), then submit.
  // ---------------------------------------------------------------------------

  function _l2OpHash(bytes32 newL2, uint32 newVersion) internal view returns (bytes32) {
    Registry.User memory user = registry.getUser(USER_ID);
    return
      keccak256(
        abi.encode(Registry.updateUserL2Address.selector, user.l2Address, user.rollupVersion, newL2, newVersion)
      );
  }

  function _doUpdateL2(bytes32 newL2, uint32 newVersion, uint256 nonce, uint256 signerKey) internal {
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _signUpdate(signerKey, USER_ID, nonce, deadline, _l2OpHash(newL2, newVersion));
    registry.updateUserL2Address(USER_ID, newL2, newVersion, 0, nonce, deadline, auth);
  }

  /// @dev Signs a name change with key 1. Reads the user's current name hash via an external call,
  ///      so tests must invoke this *before* arming `vm.expectRevert`.
  function _nameChangeAuth(bytes32 newNameHash, uint256 nonce, uint256 deadline)
    internal
    view
    returns (WebAuthn.WebAuthnAuth memory)
  {
    bytes32 opHash =
      keccak256(abi.encode(Registry.updateUserNameHash.selector, registry.getUser(USER_ID).nameHash, newNameHash));
    return _signUpdate(p256Key1, USER_ID, nonce, deadline, opHash);
  }

  function _doUpdateNameHash(bytes32 newNameHash, uint256 nonce, Registry.DomainAuth memory domainAuth) internal {
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _nameChangeAuth(newNameHash, nonce, deadline);
    registry.updateUserNameHash(USER_ID, newNameHash, 0, nonce, deadline, auth, domainAuth);
  }

  function _addKey(Registry.AuthKey memory key, uint256 nonce) internal {
    uint256 deadline = block.timestamp + 1 days;
    bytes32 opHash = keccak256(abi.encode(Registry.addUserAuthKey.selector, key));
    WebAuthn.WebAuthnAuth memory auth = _signUpdate(p256Key1, USER_ID, nonce, deadline, opHash);
    registry.addUserAuthKey(USER_ID, key, 0, nonce, deadline, auth);
  }

  function _removeKey(uint256 keyIndexToRemove, uint256 signatureKeyIndex, uint256 signerKey, uint256 nonce) internal {
    uint256 deadline = block.timestamp + 1 days;
    Registry.R1Point memory keyToRemove = registry.getUser(USER_ID).authKeys[keyIndexToRemove].key;
    bytes32 opHash = keccak256(abi.encode(Registry.removeUserAuthKey.selector, keyIndexToRemove, keyToRemove));
    WebAuthn.WebAuthnAuth memory auth = _signUpdate(signerKey, USER_ID, nonce, deadline, opHash);
    registry.removeUserAuthKey(USER_ID, keyIndexToRemove, signatureKeyIndex, nonce, deadline, auth);
  }

  // ---------------------------------------------------------------------------
  // updateUserL2Address (also exercises the shared _verifyOperationAuthorizedByUser path)
  // ---------------------------------------------------------------------------

  function test_updateL2Address_updatesStateAndEmits() public {
    bytes32 newL2 = keccak256("alice-l2-v2");
    uint32 newVersion = ROLLUP_VERSION + 1;

    vm.expectEmit(address(registry));
    emit Registry.UserL2AddressChange(USER_ID, USER_L2_ADDRESS, newL2, ROLLUP_VERSION, newVersion);
    _doUpdateL2(newL2, newVersion, 1, p256Key1);

    Registry.User memory user = registry.getUser(USER_ID);
    assertEq(user.l2Address, newL2);
    assertEq(user.rollupVersion, newVersion);
    assertTrue(registry.usedNonces(USER_ID, 1));
  }

  function test_update_revertsOnUnknownUser() public {
    vm.expectRevert(Registry.UserNotFound.selector);
    registry.updateUserL2Address(USER_ID_2, bytes32(0), 0, 0, 1, block.timestamp + 1 days, _emptyWebAuthnAuth());
  }

  function test_update_revertsOnAuthKeyIndexOutOfBounds() public {
    vm.expectRevert(Registry.AuthKeyIndexOutOfBounds.selector);
    registry.updateUserL2Address(USER_ID, bytes32(0), 0, 1, 1, block.timestamp + 1 days, _emptyWebAuthnAuth());
  }

  function test_update_revertsOnExpiredDeadline() public {
    vm.expectRevert(Registry.AuthExpired.selector);
    registry.updateUserL2Address(USER_ID, bytes32(0), 0, 0, 1, block.timestamp - 1, _emptyWebAuthnAuth());
  }

  function test_update_revertsOnReusedNonce() public {
    _doUpdateL2(keccak256("first"), 1, 1, p256Key1);

    // Correctly signed over the *current* state, but the (user, nonce) pair is already burnt.
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _signUpdate(p256Key1, USER_ID, 1, deadline, _l2OpHash(keccak256("second"), 2));
    vm.expectRevert(Registry.NonceAlreadyUsed.selector);
    registry.updateUserL2Address(USER_ID, keccak256("second"), 2, 0, 1, deadline, auth);
  }

  function test_update_revertsOnSignatureFromWrongKey() public {
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _signUpdate(p256Key2, USER_ID, 1, deadline, _l2OpHash(keccak256("new-l2"), 1));

    vm.expectRevert(Registry.InvalidSignature.selector);
    registry.updateUserL2Address(USER_ID, keccak256("new-l2"), 1, 0, 1, deadline, auth);
  }

  function test_update_revertsOnTamperedNewValue() public {
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _signUpdate(p256Key1, USER_ID, 1, deadline, _l2OpHash(keccak256("signed"), 1));

    vm.expectRevert(Registry.InvalidSignature.selector);
    registry.updateUserL2Address(USER_ID, keccak256("submitted"), 1, 0, 1, deadline, auth);
  }

  // The operation hash binds the expected *old* value: of two concurrently signed updates, only
  // the first to land can execute, so a leftover authorization cannot restore stale state.
  function test_update_staleAuthorizationCannotExecuteAfterStateChanged() public {
    uint256 deadline = block.timestamp + 1 days;
    bytes32 opHashA = _l2OpHash(keccak256("l2-A"), 1);
    bytes32 opHashB = _l2OpHash(keccak256("l2-B"), 2);
    WebAuthn.WebAuthnAuth memory authA = _signUpdate(p256Key1, USER_ID, 1, deadline, opHashA);
    WebAuthn.WebAuthnAuth memory authB = _signUpdate(p256Key1, USER_ID, 2, deadline, opHashB);

    registry.updateUserL2Address(USER_ID, keccak256("l2-A"), 1, 0, 1, deadline, authA);

    // authB was signed while the old L2 address was still in place; it must now be dead even
    // though its nonce is unused.
    vm.expectRevert(Registry.InvalidSignature.selector);
    registry.updateUserL2Address(USER_ID, keccak256("l2-B"), 2, 0, 2, deadline, authB);
  }

  function test_update_failedAttemptDoesNotBurnNonce() public {
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory badAuth =
      _signUpdate(p256Key2, USER_ID, 1, deadline, _l2OpHash(keccak256("new-l2"), 1));

    vm.expectRevert(Registry.InvalidSignature.selector);
    registry.updateUserL2Address(USER_ID, keccak256("new-l2"), 1, 0, 1, deadline, badAuth);

    assertFalse(registry.usedNonces(USER_ID, 1));
    _doUpdateL2(keccak256("new-l2"), 1, 1, p256Key1);
    assertEq(registry.getUser(USER_ID).l2Address, keccak256("new-l2"));
  }

  // ---------------------------------------------------------------------------
  // updateUserNameHash
  // ---------------------------------------------------------------------------

  function test_updateNameHash_movesReverseMapping() public {
    bytes32 newNameHash = keccak256("namehash(alice2.oxide.eth)");
    uint256 deadline = block.timestamp + 1 days;

    vm.expectEmit(address(registry));
    emit Registry.UserNameHashChange(USER_ID, NAME_HASH, newNameHash);
    _doUpdateNameHash(newNameHash, 1, _domainAuth(newNameHash, authKey1, 1, deadline));

    assertEq(registry.getUser(USER_ID).nameHash, newNameHash);
    assertEq(registry.userIdentifiers(newNameHash), USER_ID);
    assertEq(registry.userIdentifiers(NAME_HASH), bytes32(0)); // old name is freed
    assertTrue(registry.usedDomainOwnerNonces(1));

    // The freed name is claimable again by a fresh signup.
    Registry.User memory user2 = _userFixture2();
    user2.nameHash = NAME_HASH;
    _signupUser(USER_ID_2, user2, p256Key2);
    assertEq(registry.userIdentifiers(NAME_HASH), USER_ID_2);
  }

  function test_updateNameHash_revertsOnEmptyNameHash() public {
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _nameChangeAuth(bytes32(0), 1, deadline);

    vm.expectRevert(Registry.EmptyNameHash.selector);
    registry.updateUserNameHash(USER_ID, bytes32(0), 0, 1, deadline, auth, _emptyDomainAuth());
  }

  function test_updateNameHash_revertsOnTakenNameHash() public {
    _signupUser(USER_ID_2, _userFixture2(), p256Key2);
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _nameChangeAuth(NAME_HASH_2, 1, deadline);

    vm.expectRevert(Registry.NameHashAlreadyRegistered.selector);
    registry.updateUserNameHash(USER_ID, NAME_HASH_2, 0, 1, deadline, auth, _emptyDomainAuth());
  }

  // Re-claiming the currently held name also trips the collision check, because the reverse
  // mapping already points at this user. Pinned intentionally; see audit notes.
  function test_updateNameHash_revertsOnOwnCurrentNameHash() public {
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _nameChangeAuth(NAME_HASH, 1, deadline);

    vm.expectRevert(Registry.NameHashAlreadyRegistered.selector);
    registry.updateUserNameHash(USER_ID, NAME_HASH, 0, 1, deadline, auth, _emptyDomainAuth());
  }

  function test_updateNameHash_revertsOnExpiredDomainAuth() public {
    bytes32 newNameHash = keccak256("namehash(alice2.oxide.eth)");
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _nameChangeAuth(newNameHash, 1, deadline);
    Registry.DomainAuth memory domainAuth = _domainAuth(newNameHash, authKey1, 1, block.timestamp - 1);

    vm.expectRevert(Registry.DomainAuthExpired.selector);
    registry.updateUserNameHash(USER_ID, newNameHash, 0, 1, deadline, auth, domainAuth);
  }

  function test_updateNameHash_revertsOnReusedDomainNonce() public {
    bytes32 newNameHash = keccak256("namehash(alice2.oxide.eth)");
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _nameChangeAuth(newNameHash, 1, deadline);
    // Nonce 1000 was consumed by the signup in setUp (the base helper's counter starts there).
    Registry.DomainAuth memory domainAuth = _domainAuth(newNameHash, authKey1, 1000, deadline);

    vm.expectRevert(Registry.DomainNonceAlreadyUsed.selector);
    registry.updateUserNameHash(USER_ID, newNameHash, 0, 1, deadline, auth, domainAuth);
  }

  // The domain auth must authorize exactly the key that signed the change (authKeys[keyIndex]).
  function test_updateNameHash_revertsOnDomainAuthForDifferentKey() public {
    bytes32 newNameHash = keccak256("namehash(alice2.oxide.eth)");
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _nameChangeAuth(newNameHash, 1, deadline);
    Registry.DomainAuth memory domainAuth = _domainAuth(newNameHash, authKey2, 1, deadline);

    vm.expectRevert(Registry.InvalidDomainSignature.selector);
    registry.updateUserNameHash(USER_ID, newNameHash, 0, 1, deadline, auth, domainAuth);
  }

  function test_updateNameHash_revertsOnDomainAuthFromWrongSigner() public {
    bytes32 newNameHash = keccak256("namehash(alice2.oxide.eth)");
    uint256 deadline = block.timestamp + 1 days;
    WebAuthn.WebAuthnAuth memory auth = _nameChangeAuth(newNameHash, 1, deadline);
    (, uint256 malloryKey) = makeAddrAndKey("mallory");
    Registry.DomainAuth memory domainAuth = _domainAuthSignedBy(malloryKey, newNameHash, authKey1, 1, deadline);

    vm.expectRevert(Registry.InvalidDomainSignature.selector);
    registry.updateUserNameHash(USER_ID, newNameHash, 0, 1, deadline, auth, domainAuth);
  }

  // ---------------------------------------------------------------------------
  // updateUserStealthPublicKey / updateUserResolver
  // ---------------------------------------------------------------------------

  function test_updateStealthPublicKey_updatesStateAndEmits() public {
    Registry.K1Point memory oldKey = Registry.K1Point(USER_STEALTH_X, USER_STEALTH_Y);
    Registry.K1Point memory newKey = Registry.K1Point(uint256(keccak256("new-x")), uint256(keccak256("new-y")));
    uint256 deadline = block.timestamp + 1 days;
    bytes32 opHash = keccak256(abi.encode(Registry.updateUserStealthPublicKey.selector, oldKey, newKey));
    WebAuthn.WebAuthnAuth memory auth = _signUpdate(p256Key1, USER_ID, 1, deadline, opHash);

    vm.expectEmit(address(registry));
    emit Registry.UserStealthPublicKeyChange(USER_ID, oldKey, newKey);
    registry.updateUserStealthPublicKey(USER_ID, newKey, 0, 1, deadline, auth);

    assertEq(registry.getUser(USER_ID).stealthPublicKey.x, newKey.x);
    assertEq(registry.getUser(USER_ID).stealthPublicKey.y, newKey.y);
  }

  function test_updateStealthPublicKey_revertsOnTamperedKey() public {
    Registry.K1Point memory oldKey = Registry.K1Point(USER_STEALTH_X, USER_STEALTH_Y);
    Registry.K1Point memory signedKey = Registry.K1Point(1, 2);
    uint256 deadline = block.timestamp + 1 days;
    bytes32 opHash = keccak256(abi.encode(Registry.updateUserStealthPublicKey.selector, oldKey, signedKey));
    WebAuthn.WebAuthnAuth memory auth = _signUpdate(p256Key1, USER_ID, 1, deadline, opHash);

    vm.expectRevert(Registry.InvalidSignature.selector);
    registry.updateUserStealthPublicKey(USER_ID, Registry.K1Point(3, 4), 0, 1, deadline, auth);
  }

  function test_updateResolver_updatesStateAndEmits() public {
    address newResolver = makeAddr("newResolver");
    uint256 deadline = block.timestamp + 1 days;
    bytes32 opHash = keccak256(abi.encode(Registry.updateUserResolver.selector, resolverAddr, newResolver));
    WebAuthn.WebAuthnAuth memory auth = _signUpdate(p256Key1, USER_ID, 1, deadline, opHash);

    vm.expectEmit(address(registry));
    emit Registry.UserResolverChange(USER_ID, resolverAddr, newResolver);
    registry.updateUserResolver(USER_ID, newResolver, 0, 1, deadline, auth);

    assertEq(registry.getUser(USER_ID).resolver, newResolver);
  }

  // ---------------------------------------------------------------------------
  // addUserAuthKey
  // ---------------------------------------------------------------------------

  function test_addAuthKey_appendsAndNewKeyCanAuthorize() public {
    Registry.AuthKey memory newKey = Registry.AuthKey({key: authKey2, metadata: "passkey:backup"});

    vm.expectEmit(address(registry));
    emit Registry.UserAuthKeyAdded(USER_ID, 1, newKey);
    _addKey(newKey, 1);

    Registry.User memory user = registry.getUser(USER_ID);
    assertEq(user.authKeys.length, 2);
    assertEq(user.authKeys[1].key.x, authKey2.x);
    assertEq(user.authKeys[1].key.y, authKey2.y);
    assertEq(user.authKeys[1].metadata, "passkey:backup");

    // The freshly added key (index 1) authorizes a subsequent update end to end.
    address newResolver = makeAddr("newResolver");
    uint256 deadline = block.timestamp + 1 days;
    bytes32 opHash = keccak256(abi.encode(Registry.updateUserResolver.selector, resolverAddr, newResolver));
    WebAuthn.WebAuthnAuth memory auth = _signUpdate(p256Key2, USER_ID, 2, deadline, opHash);
    registry.updateUserResolver(USER_ID, newResolver, 1, 2, deadline, auth);
    assertEq(registry.getUser(USER_ID).resolver, newResolver);
  }

  function test_addAuthKey_revertsOnTamperedKey() public {
    Registry.AuthKey memory signedKey = Registry.AuthKey({key: authKey2, metadata: ""});
    uint256 deadline = block.timestamp + 1 days;
    bytes32 opHash = keccak256(abi.encode(Registry.addUserAuthKey.selector, signedKey));
    WebAuthn.WebAuthnAuth memory auth = _signUpdate(p256Key1, USER_ID, 1, deadline, opHash);

    Registry.AuthKey memory submittedKey = Registry.AuthKey({key: authKey3, metadata: ""});
    vm.expectRevert(Registry.InvalidSignature.selector);
    registry.addUserAuthKey(USER_ID, submittedKey, 0, 1, deadline, auth);
  }

  function test_addAuthKey_revertsOnUnknownUser() public {
    Registry.AuthKey memory key = Registry.AuthKey({key: authKey2, metadata: ""});
    vm.expectRevert(Registry.UserNotFound.selector);
    registry.addUserAuthKey(USER_ID_2, key, 0, 1, block.timestamp + 1 days, _emptyWebAuthnAuth());
  }

  // ---------------------------------------------------------------------------
  // removeUserAuthKey
  // ---------------------------------------------------------------------------

  function _setupThreeKeys() internal {
    _addKey(Registry.AuthKey({key: authKey2, metadata: "passkey:2"}), 101);
    _addKey(Registry.AuthKey({key: authKey3, metadata: "passkey:3"}), 102);
  }

  function test_removeAuthKey_swapAndPopMiddle() public {
    _setupThreeKeys(); // [key1, key2, key3]

    vm.expectEmit(address(registry));
    emit Registry.UserAuthKeyRemoved(USER_ID, 0);
    vm.expectEmit(address(registry));
    emit Registry.UserAuthKeyMoved(USER_ID, 2, 0);
    _removeKey(0, 2, p256Key3, 1); // remove key1, authorized by key3

    Registry.User memory user = registry.getUser(USER_ID);
    assertEq(user.authKeys.length, 2);
    // key3 (formerly last) was swapped into slot 0; key2 stays at slot 1.
    assertEq(user.authKeys[0].key.x, authKey3.x);
    assertEq(user.authKeys[0].metadata, "passkey:3");
    assertEq(user.authKeys[1].key.x, authKey2.x);
  }

  function test_removeAuthKey_lastIndexEmitsNoMove() public {
    _setupThreeKeys();

    vm.recordLogs();
    _removeKey(2, 0, p256Key1, 1);

    Vm.Log[] memory logs = vm.getRecordedLogs();
    assertEq(logs.length, 1);
    assertEq(logs[0].topics[0], Registry.UserAuthKeyRemoved.selector);

    Registry.User memory user = registry.getUser(USER_ID);
    assertEq(user.authKeys.length, 2);
    assertEq(user.authKeys[0].key.x, authKey1.x);
    assertEq(user.authKeys[1].key.x, authKey2.x);
  }

  function test_removeAuthKey_revertsWhenOnlyKey() public {
    vm.expectRevert(Registry.EmptyAuthKeys.selector);
    registry.removeUserAuthKey(USER_ID, 0, 0, 1, block.timestamp + 1 days, _emptyWebAuthnAuth());
  }

  function test_removeAuthKey_revertsOnIndexOutOfBounds() public {
    _setupThreeKeys();
    vm.expectRevert(Registry.AuthKeyIndexOutOfBounds.selector);
    registry.removeUserAuthKey(USER_ID, 3, 0, 1, block.timestamp + 1 days, _emptyWebAuthnAuth());
  }

  function test_removeAuthKey_revertsOnUnknownUser() public {
    vm.expectRevert(Registry.UserNotFound.selector);
    registry.removeUserAuthKey(USER_ID_2, 0, 0, 1, block.timestamp + 1 days, _emptyWebAuthnAuth());
  }

  // A key may authorize its own removal, but is dead immediately afterwards.
  function test_removeAuthKey_selfRemovalThenKeyUnusable() public {
    _addKey(Registry.AuthKey({key: authKey2, metadata: "passkey:2"}), 101); // [key1, key2]
    _removeKey(1, 1, p256Key2, 1); // key2 removes itself

    assertEq(registry.getUser(USER_ID).authKeys.length, 1);

    // key2 can no longer authorize anything: its old index is out of bounds, and slot 0 holds key1.
    uint256 deadline = block.timestamp + 1 days;
    bytes32 opHash = _l2OpHash(keccak256("new-l2"), 1);
    WebAuthn.WebAuthnAuth memory auth = _signUpdate(p256Key2, USER_ID, 2, deadline, opHash);

    vm.expectRevert(Registry.AuthKeyIndexOutOfBounds.selector);
    registry.updateUserL2Address(USER_ID, keccak256("new-l2"), 1, 1, 2, deadline, auth);

    vm.expectRevert(Registry.InvalidSignature.selector);
    registry.updateUserL2Address(USER_ID, keccak256("new-l2"), 1, 0, 2, deadline, auth);
  }

  // The operation hash binds (index, key value): a removal signed for a slot whose occupant has
  // since changed (here via swap-and-pop) must not remove the new occupant.
  function test_removeAuthKey_staleRemovalCannotRemoveRelocatedKey() public {
    _setupThreeKeys(); // [key1, key2, key3]

    // Pre-sign removal of (index 1, key2) under nonce 2...
    uint256 deadline = block.timestamp + 1 days;
    bytes32 opHash = keccak256(abi.encode(Registry.removeUserAuthKey.selector, uint256(1), authKey2));
    WebAuthn.WebAuthnAuth memory staleAuth = _signUpdate(p256Key1, USER_ID, 2, deadline, opHash);

    // ...but key2 is removed first (nonce 1), pulling key3 into slot 1.
    _removeKey(1, 0, p256Key1, 1); // [key1, key3]

    // The pre-signed removal now points at a slot occupied by key3 and must die.
    vm.expectRevert(Registry.InvalidSignature.selector);
    registry.removeUserAuthKey(USER_ID, 1, 0, 2, deadline, staleAuth);
  }
}
