// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DomainAuth} from "@periphery/interfaces/IAccountRegistry.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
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
  // Public-key validation (rationale on `_isValidPublicKey`)
  // ---------------------------------------------------------------------------

  function _expectInvalidKey(uint256 x, uint256 y) internal {
    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__InvalidPublicKey.selector);
    registry.updateUserPublicKey(AccountRegistry.K1Point(x, y));
  }

  function test_updatePublicKey_revertsOnZeroX() public {
    _expectInvalidKey(0, G_Y);
  }

  function test_updatePublicKey_revertsOnXAtGroupOrder() public {
    _expectInvalidKey(SECP256K1_N, G_Y);
  }

  // x = 5 is in range but no curve point has it: 5^3 + 7 is not a quadratic residue mod p.
  function test_updatePublicKey_revertsOnOffCurveX() public {
    _expectInvalidKey(5, G_Y);
  }

  function test_updatePublicKey_revertsOnYAtFieldOrder() public {
    _expectInvalidKey(G_X, SECP256K1_P);
  }

  // The right x with the wrong y
  function test_updatePublicKey_revertsOnMismatchedY() public {
    _expectInvalidKey(G_X, USER_PUBLIC_KEY_Y);
  }

  // ---------------------------------------------------------------------------
  // updateUserBn254Key
  // ---------------------------------------------------------------------------

  function test_updateBn254Key_updatesStateAndEmits() public {
    AccountRegistry.G2Point memory newKey = _g2Generator();

    AccountRegistry.User memory expected = registry.getUser(userAddr);
    expected.bn254Key = newKey;

    vm.expectEmit(address(registry));
    emit AccountRegistry.UserUpdated(userAddr, expected);
    vm.prank(userAddr);
    registry.updateUserBn254Key(newKey);

    AccountRegistry.User memory user = registry.getUser(userAddr);
    assertEq(user.bn254Key.xIm, newKey.xIm);
    assertEq(user.bn254Key.xRe, newKey.xRe);
    assertEq(user.bn254Key.yIm, newKey.yIm);
    assertEq(user.bn254Key.yRe, newKey.yRe);
  }

  function test_updateBn254Key_revertsWhenNotOwner() public {
    vm.prank(userAddr2);
    vm.expectRevert(Errors.AccountRegistry__UserNotFound.selector);
    registry.updateUserBn254Key(_g2Generator());
  }

  // ---------------------------------------------------------------------------
  // BN254 G2 key validation (rationale on `_isValidBn254Key`)
  // ---------------------------------------------------------------------------

  function _expectInvalidBn254Key(AccountRegistry.G2Point memory key) internal {
    vm.prank(userAddr);
    vm.expectRevert(Errors.AccountRegistry__InvalidBn254Key.selector);
    registry.updateUserBn254Key(key);
  }

  function test_updateBn254Key_revertsOnInfinity() public {
    _expectInvalidBn254Key(AccountRegistry.G2Point(0, 0, 0, 0));
  }

  function test_updateBn254Key_revertsOnNonCanonicalCoordinate() public {
    AccountRegistry.G2Point memory key = _g2Generator();
    key.yIm += BN254_P;
    _expectInvalidBn254Key(key);
  }

  // Swapped (real-first) coefficients do not name a point on the twist.
  function test_updateBn254Key_revertsOnSwappedCoefficients() public {
    _expectInvalidBn254Key(AccountRegistry.G2Point(BN254_G2_X_RE, BN254_G2_X_IM, BN254_G2_Y_RE, BN254_G2_Y_IM));
  }

  function test_updateBn254Key_revertsOnOffTwistPoint() public {
    _expectInvalidBn254Key(AccountRegistry.G2Point(1, 2, 3, 4));
  }

  function test_updateBn254Key_revertsOnWrongSubgroupPoint() public {
    _expectInvalidBn254Key(
      AccountRegistry.G2Point(WRONG_SUBGROUP_X_IM, WRONG_SUBGROUP_X_RE, WRONG_SUBGROUP_Y_IM, WRONG_SUBGROUP_Y_RE)
    );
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
