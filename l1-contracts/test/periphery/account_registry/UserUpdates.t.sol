// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DomainAuth} from "@periphery/interfaces/IAccountRegistry.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {Secp256k1} from "@core/lib/Secp256k1.sol";
import {Errors} from "@periphery/Errors.sol";

contract UserUpdatesTest is AccountRegistryTestBase {
  function setUp() public override {
    super.setUp();
    _registerDefaultUser();
  }

  // ---------------------------------------------------------------------------
  // updateUserL2Address
  // ---------------------------------------------------------------------------

  function test_updateL2Address_updatesStateAndEmits() public {
    bytes32 newL2 = keccak256("alice-l2-v2");
    uint256 newVersion = ROLLUP_VERSION + 1;

    AccountRegistry.User memory expected = registry.getUser(userAddr);
    expected.l2Address = newL2;
    expected.rollupVersion = newVersion;

    vm.expectEmit(address(registry));
    emit AccountRegistry.UserUpdated(userAddr, expected);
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
    DomainAuth memory domainAuth = _domainAuth(newNameHash, userAddr, 1, block.timestamp + 1 days);

    AccountRegistry.User memory expected = registry.getUser(userAddr);
    expected.nameHash = newNameHash;

    vm.expectEmit(address(registry));
    emit AccountRegistry.NameClaimed(userAddr, newNameHash, domainAuth.nonce, domainAuth.deadline, domainAuth.signature);
    vm.expectEmit(address(registry));
    emit AccountRegistry.UserUpdated(userAddr, expected);
    vm.prank(userAddr);
    registry.updateUserNameHash(newNameHash, domainAuth);

    assertEq(registry.getUser(userAddr).nameHash, newNameHash);
    assertEq(registry.userByNameHash(newNameHash), userAddr);
    assertEq(registry.userByNameHash(NAME_HASH), address(0)); // old name is freed
    assertTrue(registry.usedDomainOwnerNonces(1));

    // The freed name is claimable again by a fresh registration.
    AccountRegistry.User memory user2 = _userFixture2();
    user2.nameHash = NAME_HASH;
    _registerUser(userAddr2, user2);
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
    _registerUser(userAddr2, _userFixture2());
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
    // Nonce 1000 was consumed by the registration in setUp (the base helper's counter starts there).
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
  // updateUserPublicKey / updateUserResolverOperator
  // ---------------------------------------------------------------------------

  function test_updatePublicKey_updatesStateAndEmits() public {
    AccountRegistry.K1Point memory newKey = AccountRegistry.K1Point(G_X, G_Y);

    AccountRegistry.User memory expected = registry.getUser(userAddr);
    expected.publicKey = newKey;

    vm.expectEmit(address(registry));
    emit AccountRegistry.UserUpdated(userAddr, expected);
    vm.prank(userAddr);
    registry.updateUserPublicKey(newKey);

    assertEq(registry.getUser(userAddr).publicKey.x, newKey.x);
    assertEq(registry.getUser(userAddr).publicKey.y, newKey.y);
  }

  function test_updatePublicKey_revertsWhenNotOwner() public {
    vm.prank(userAddr2);
    vm.expectRevert(Errors.AccountRegistry__UserNotFound.selector);
    registry.updateUserPublicKey(AccountRegistry.K1Point(G_X, G_Y));
  }

  // ---------------------------------------------------------------------------
  // Public-key validation: the registry only asks whether the key is a curve point (`Secp256k1.isOnCurve`).
  // The scalar bound `x < N` that the ecrecover-as-ecmul derivation needs is enforced where it is used, in
  // `Resolver._deriveRecoveryAddress`, not here.
  // ---------------------------------------------------------------------------

  function _expectInvalidKey(uint256 x, uint256 y) internal {
    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__InvalidPublicKey.selector);
    registry.updateUserPublicKey(AccountRegistry.K1Point(x, y));
  }

  function test_updatePublicKey_revertsOnZeroX() public {
    _expectInvalidKey(0, G_Y);
  }

  // `N` paired with the wrong `y` is rejected like any other off-curve point, not because of the group order.
  function test_updatePublicKey_revertsOnOffCurveXAtGroupOrder() public {
    _expectInvalidKey(Secp256k1.N, G_Y);
  }

  // `x == N` is a real curve point (`N < P`, and `N^3 + 7` is a quadratic residue). The registry accepts it: the
  // scalar bound belongs to `Resolver._deriveRecoveryAddress`, which rejects the key when it is actually used.
  function test_updatePublicKey_acceptsOnCurvePointAtGroupOrder() public {
    vm.prank(userAddr);
    registry.updateUserPublicKey(AccountRegistry.K1Point(GROUP_ORDER_X, GROUP_ORDER_Y));
    assertEq(registry.getUser(userAddr).publicKey.x, GROUP_ORDER_X);
  }

  // x = 5 is in range but no curve point has it: 5^3 + 7 is not a quadratic residue mod p.
  function test_updatePublicKey_revertsOnOffCurveX() public {
    _expectInvalidKey(5, G_Y);
  }

  function test_updatePublicKey_revertsOnYAtFieldOrder() public {
    _expectInvalidKey(G_X, Secp256k1.P);
  }

  // The right x with the wrong y
  function test_updatePublicKey_revertsOnMismatchedY() public {
    _expectInvalidKey(G_X, USER_PUBLIC_KEY_Y);
  }

  function test_updateUserResolverOperator_updatesStateAndEmits() public {
    address newResolverOperator = makeAddr("newResolverOperator");

    AccountRegistry.User memory expected = registry.getUser(userAddr);
    expected.resolverOperator = newResolverOperator;

    vm.expectEmit(address(registry));
    emit AccountRegistry.UserUpdated(userAddr, expected);
    vm.prank(userAddr);
    registry.updateUserResolverOperator(newResolverOperator);

    assertEq(registry.getUser(userAddr).resolverOperator, newResolverOperator);
  }

  function test_updateUserResolverOperator_revertsWhenNotOwner() public {
    vm.prank(userAddr2);
    vm.expectRevert(Errors.AccountRegistry__UserNotFound.selector);
    registry.updateUserResolverOperator(makeAddr("newResolverOperator"));
  }
}
