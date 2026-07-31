// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {Errors} from "@periphery/Errors.sol";

contract UserUpdatesTest is AccountRegistryTestBase {
  function setUp() public override {
    super.setUp();
    _signupDefaultUser();
  }

  // ---------------------------------------------------------------------------
  // updateUserL2Address
  // ---------------------------------------------------------------------------

  function test_updateL2Address_updatesStateAndEmits() public {
    bytes32 newL2 = keccak256("alice-l2-v2");
    uint256 newVersion = ROLLUP_VERSION + 1;

    vm.expectEmit(address(registry));
    emit AccountRegistry.UserL2AddressChange(userAddr, USER_L2_ADDRESS, newL2, ROLLUP_VERSION, newVersion);
    vm.prank(userAddr);
    registry.updateUserL2Address(newL2, newVersion);

    AccountRegistry.User memory user = registry.getUser(userAddr);
    assertEq(user.l2Address, newL2);
    assertEq(user.rollupVersion, newVersion);
  }

  // Records are keyed by msg.sender: a caller without a record hits its own (empty) slot.
  function test_updateL2Address_revertsWhenNotOwner() public {
    vm.prank(userAddr2);
    vm.expectRevert(Errors.AccountRegistry__UserNotFound.selector);
    registry.updateUserL2Address(keccak256("x"), 1);
  }

  // ---------------------------------------------------------------------------
  // updateUserNameHash
  // ---------------------------------------------------------------------------

  function test_updateNameHash_movesReverseMapping() public {
    bytes32 newNameHash = keccak256("namehash(alice2.oxide.eth)");
    AccountRegistry.DomainAuth memory domainAuth = _domainAuth(newNameHash, userAddr, 1, block.timestamp + 1 days);

    vm.expectEmit(address(registry));
    emit AccountRegistry.NameClaimed(userAddr, newNameHash, domainAuth.nonce, domainAuth.deadline, domainAuth.signature);
    vm.expectEmit(address(registry));
    emit AccountRegistry.UserNameHashChange(userAddr, NAME_HASH, newNameHash);
    vm.prank(userAddr);
    registry.updateUserNameHash(newNameHash, domainAuth);

    assertEq(registry.getUser(userAddr).nameHash, newNameHash);
    assertEq(registry.userByNameHash(newNameHash), userAddr);
    assertEq(registry.userByNameHash(NAME_HASH), address(0)); // old name is freed
    assertTrue(registry.usedDomainOwnerNonces(1));

    // The freed name is claimable again by a fresh signup.
    AccountRegistry.User memory user2 = _userFixture2();
    user2.nameHash = NAME_HASH;
    _signupUser(userAddr2, user2);
    assertEq(registry.userByNameHash(NAME_HASH), userAddr2);
  }

  function test_updateNameHash_revertsWhenNotOwner() public {
    bytes32 newNameHash = keccak256("namehash(alice2.oxide.eth)");
    vm.prank(userAddr2);
    vm.expectRevert(Errors.AccountRegistry__UserNotFound.selector);
    registry.updateUserNameHash(newNameHash, _domainAuth(newNameHash, userAddr2, 1, block.timestamp + 1 days));
  }

  function test_updateNameHash_revertsOnEmptyNameHash() public {
    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__EmptyNameHash.selector);
    registry.updateUserNameHash(bytes32(0), _emptyDomainAuth());
  }

  function test_updateNameHash_revertsOnTakenNameHash() public {
    _signupUser(userAddr2, _userFixture2());
    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__NameHashAlreadyRegistered.selector);
    registry.updateUserNameHash(NAME_HASH_2, _emptyDomainAuth());
  }

  // Re-claiming the currently held name also trips the collision check, because the reverse
  // mapping already points at this user. Pinned intentionally; see audit notes.
  function test_updateNameHash_revertsOnOwnCurrentNameHash() public {
    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__NameHashAlreadyRegistered.selector);
    registry.updateUserNameHash(NAME_HASH, _emptyDomainAuth());
  }

  function test_updateNameHash_revertsOnExpiredDomainAuth() public {
    bytes32 newNameHash = keccak256("namehash(alice2.oxide.eth)");
    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__DomainAuthExpired.selector);
    registry.updateUserNameHash(newNameHash, _domainAuth(newNameHash, userAddr, 1, block.timestamp - 1));
  }

  function test_updateNameHash_revertsOnReusedDomainNonce() public {
    bytes32 newNameHash = keccak256("namehash(alice2.oxide.eth)");
    // Nonce 1000 was consumed by the signup in setUp (the base helper's counter starts there).
    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__DomainNonceAlreadyUsed.selector);
    registry.updateUserNameHash(newNameHash, _domainAuth(newNameHash, userAddr, 1000, block.timestamp + 1 days));
  }

  function test_updateNameHash_revertsOnDomainAuthFromWrongSigner() public {
    bytes32 newNameHash = keccak256("namehash(alice2.oxide.eth)");
    (, uint256 malloryKey) = makeAddrAndKey("mallory");
    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    registry.updateUserNameHash(
      newNameHash, _domainAuthSignedBy(malloryKey, newNameHash, userAddr, 1, block.timestamp + 1 days)
    );
  }

  // ---------------------------------------------------------------------------
  // updateUserStealthPublicKey / updateUserResolver
  // ---------------------------------------------------------------------------

  function test_updateStealthPublicKey_updatesStateAndEmits() public {
    AccountRegistry.K1Point memory oldKey = AccountRegistry.K1Point(USER_STEALTH_X, USER_STEALTH_Y);
    AccountRegistry.K1Point memory newKey = AccountRegistry.K1Point(G_X, G_Y);

    vm.expectEmit(address(registry));
    emit AccountRegistry.UserStealthPublicKeyChange(userAddr, oldKey, newKey);
    vm.prank(userAddr);
    registry.updateUserStealthPublicKey(newKey);

    assertEq(registry.getUser(userAddr).stealthPublicKey.x, newKey.x);
    assertEq(registry.getUser(userAddr).stealthPublicKey.y, newKey.y);
  }

  function test_updateStealthPublicKey_revertsWhenNotOwner() public {
    vm.prank(userAddr2);
    vm.expectRevert(Errors.AccountRegistry__UserNotFound.selector);
    registry.updateUserStealthPublicKey(AccountRegistry.K1Point(G_X, G_Y));
  }

  // ---------------------------------------------------------------------------
  // Stealth-key validation
  //
  // `_deriveRecoveryAddress` hands `x` to `ecrecover` as both `r` and `s` and lets the precompile lift it back to
  // the point, so a registered key must be on the curve with `x` in [1, n). Rejecting it here keeps that derivation
  // total; a stored key that failed any of these would brick its owner's resolutions.
  // ---------------------------------------------------------------------------

  function _expectInvalidKey(uint256 x, uint256 y) internal {
    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__InvalidPublicKey.selector);
    registry.updateUserStealthPublicKey(AccountRegistry.K1Point(x, y));
  }

  function test_updateStealthPublicKey_revertsOnZeroX() public {
    _expectInvalidKey(0, G_Y);
  }

  function test_updateStealthPublicKey_revertsOnXAtGroupOrder() public {
    _expectInvalidKey(SECP256K1_N, G_Y);
  }

  // x = 5 is in range but no curve point has it: 5^3 + 7 is not a quadratic residue mod p.
  function test_updateStealthPublicKey_revertsOnOffCurveX() public {
    _expectInvalidKey(5, G_Y);
  }

  function test_updateStealthPublicKey_revertsOnYAtFieldOrder() public {
    _expectInvalidKey(G_X, SECP256K1_P);
  }

  // The right x with the wrong y: y is stored and its parity picks which of the two lifts `ecrecover` returns, so a
  // y that does not solve the curve equation for x would silently resolve to a different address.
  function test_updateStealthPublicKey_revertsOnMismatchedY() public {
    _expectInvalidKey(G_X, USER_STEALTH_Y);
  }

  function test_updateResolver_updatesStateAndEmits() public {
    address newResolver = makeAddr("newResolver");

    vm.expectEmit(address(registry));
    emit AccountRegistry.UserResolverChange(userAddr, resolverAddr, newResolver);
    vm.prank(userAddr);
    registry.updateUserResolver(newResolver);

    assertEq(registry.getUser(userAddr).resolver, newResolver);
  }

  function test_updateResolver_revertsWhenNotOwner() public {
    vm.prank(userAddr2);
    vm.expectRevert(Errors.AccountRegistry__UserNotFound.selector);
    registry.updateUserResolver(makeAddr("newResolver"));
  }
}
