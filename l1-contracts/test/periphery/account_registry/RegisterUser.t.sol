// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DomainAuth} from "@periphery/interfaces/IAccountRegistry.sol";
import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice Unit tests for `registerUser`, the registry's only record-creation path, driven here by a stand-in
///         controller address. The full registration-by-deposit flow through the real controller lives in
///         Register.t.sol.
contract RegisterUserTest is AccountRegistryTestBase {
  function _recordData(address account, AccountRegistry.User memory user) internal pure returns (bytes memory) {
    return abi.encode(account, user);
  }

  /// @dev `registerUser` with a fresh valid domain auth, called by the stand-in controller.
  function _register(address account, AccountRegistry.User memory user, DomainAuth memory domainAuth) internal {
    vm.prank(registrationControllerAddr);
    registry.registerUser(_recordData(account, user), domainAuth);
  }

  // ---------------------------------------------------------------------------
  // Caller authentication
  // ---------------------------------------------------------------------------

  function test_register_revertsForNonControllerCaller() public {
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__CallerNotRegistrationController.selector, userAddr));
    vm.prank(userAddr);
    registry.registerUser(_recordData(userAddr, _userFixture()), _emptyDomainAuth());
  }

  // The record's owner cannot self-register: even the owner address itself is rejected unless it is the controller.
  function test_register_revertsForRecordOwnerCaller() public {
    AccountRegistry.User memory user = _userFixture();
    DomainAuth memory domainAuth = _domainAuth(NAME_HASH, userAddr, nextDomainNonce++, block.timestamp + 1 days);

    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__CallerNotRegistrationController.selector, userAddr));
    vm.prank(userAddr);
    registry.registerUser(_recordData(userAddr, user), domainAuth);
  }

  // ---------------------------------------------------------------------------
  // Happy path
  // ---------------------------------------------------------------------------

  function test_register_storesRecordAndMappings() public {
    _registerUser(userAddr, _userFixture());

    AccountRegistry.User memory stored = registry.getUser(userAddr);
    assertEq(stored.nameHash, NAME_HASH);
    assertEq(stored.l2Address, USER_L2_ADDRESS);
    assertEq(stored.rollupVersion, ROLLUP_VERSION);
    assertEq(stored.publicKey.x, USER_PUBLIC_KEY_X);
    assertEq(stored.publicKey.y, USER_PUBLIC_KEY_Y);
    assertEq(stored.bn254Key.xIm, USER_BN254_KEY_X_IM);
    assertEq(stored.bn254Key.xRe, USER_BN254_KEY_X_RE);
    assertEq(stored.bn254Key.yIm, USER_BN254_KEY_Y_IM);
    assertEq(stored.bn254Key.yRe, USER_BN254_KEY_Y_RE);
    assertEq(stored.resolverOperator, resolverOperatorAddr);
    assertEq(stored.resolver, address(resolver)); // unset in the fixture: registration stamps the latest module

    assertEq(registry.userByNameHash(NAME_HASH), userAddr);
  }

  // The snapshot event carries the full stored record, so registration must emit it with the latest module stamped in.
  function test_register_emitsSnapshotEvent() public {
    AccountRegistry.User memory user = _userFixture();
    DomainAuth memory domainAuth = _domainAuth(NAME_HASH, userAddr, nextDomainNonce, block.timestamp + 1 days);

    AccountRegistry.User memory expected = user;
    expected.resolver = address(resolver);

    vm.expectEmit(address(registry));
    emit AccountRegistry.NameClaimed(userAddr, NAME_HASH, domainAuth.nonce, domainAuth.deadline, domainAuth.signature);
    vm.expectEmit(address(registry));
    emit AccountRegistry.UserUpdated(userAddr, expected);

    _register(userAddr, user, domainAuth);
  }

  function test_register_ignoresExplicitResolverAndStampsLatest() public {
    // Users do not pick resolution modules: whatever the record carries, it is stamped with `latestResolver`.
    AccountRegistry.User memory user = _userFixture();
    user.resolver = makeAddr("myOwnModule");

    _registerUser(userAddr, user);

    assertEq(registry.getUser(userAddr).resolver, address(resolver));
  }

  function test_register_burnsDomainOwnerNonce() public {
    uint256 nonce = 42;
    assertFalse(registry.usedDomainOwnerNonces(nonce));

    _register(userAddr, _userFixture(), _domainAuth(NAME_HASH, userAddr, nonce, block.timestamp + 1 days));

    assertTrue(registry.usedDomainOwnerNonces(nonce));
  }

  // ---------------------------------------------------------------------------
  // Input validation
  // ---------------------------------------------------------------------------

  function test_register_revertsOnEmptyNameHash() public {
    AccountRegistry.User memory user = _userFixture();
    user.nameHash = bytes32(0);

    vm.expectRevert(Errors.AccountRegistry__EmptyNameHash.selector);
    _register(userAddr, user, _emptyDomainAuth());
  }

  // Full coverage of the public-key constraint lives in UserUpdates.t.sol; registration shares the same validator.
  function test_register_revertsOnOffCurvePublicKey() public {
    AccountRegistry.User memory user = _userFixture();
    user.publicKey = AccountRegistry.K1Point(5, G_Y);

    vm.expectRevert(Errors.AccountRegistry__InvalidPublicKey.selector);
    _register(userAddr, user, _emptyDomainAuth());
  }

  // Full coverage of the BN254 key constraint lives in UserUpdates.t.sol; registration shares the same validator.
  function test_register_revertsOnInfinityBn254Key() public {
    AccountRegistry.User memory user = _userFixture();
    user.bn254Key = AccountRegistry.G2Point(0, 0, 0, 0);

    vm.expectRevert(Errors.AccountRegistry__InvalidBn254Key.selector);
    _register(userAddr, user, _emptyDomainAuth());
  }

  function test_register_revertsOnWrongSubgroupBn254Key() public {
    AccountRegistry.User memory user = _userFixture();
    user.bn254Key =
      AccountRegistry.G2Point(WRONG_SUBGROUP_X_IM, WRONG_SUBGROUP_X_RE, WRONG_SUBGROUP_Y_IM, WRONG_SUBGROUP_Y_RE);

    vm.expectRevert(Errors.AccountRegistry__InvalidBn254Key.selector);
    _register(userAddr, user, _emptyDomainAuth());
  }

  function test_register_revertsWhenAddressAlreadyHasRecord() public {
    _registerDefaultUser();

    // Same address registered again with a fresh (otherwise valid) record.
    AccountRegistry.User memory user = _userFixture2();
    vm.expectRevert(Errors.AccountRegistry__UserAlreadyExists.selector);
    _register(userAddr, user, _domainAuth(user.nameHash, userAddr, 1, block.timestamp + 1 days));
  }

  function test_register_revertsOnDuplicateNameHash() public {
    _registerDefaultUser();

    AccountRegistry.User memory user = _userFixture2();
    user.nameHash = NAME_HASH; // already registered to userAddr
    vm.expectRevert(Errors.AccountRegistry__NameHashAlreadyRegistered.selector);
    _register(userAddr2, user, _domainAuth(NAME_HASH, userAddr2, 1, block.timestamp + 1 days));
  }

  // ---------------------------------------------------------------------------
  // Domain-owner authorization
  // ---------------------------------------------------------------------------

  // The domain auth binds the claiming address. An authorization issued for one address cannot register the name
  // to another (the recomputed digest uses the record's owner), so claims cannot be redirected.
  function test_register_revertsWhenAuthBoundToDifferentAddress() public {
    AccountRegistry.User memory user = _userFixture();
    // Authorization issued for userAddr, record owned by userAddr2.
    DomainAuth memory domainAuth = _domainAuth(NAME_HASH, userAddr, 1, block.timestamp + 1 days);

    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    _register(userAddr2, user, domainAuth);
  }

  function test_register_revertsOnExpiredDomainAuth() public {
    DomainAuth memory domainAuth = _domainAuth(NAME_HASH, userAddr, 1, block.timestamp - 1);

    vm.expectRevert(Errors.AccountRegistry__DomainAuthExpired.selector);
    _register(userAddr, _userFixture(), domainAuth);
  }

  function test_register_revertsOnReusedDomainNonce() public {
    uint256 nonce = 7;
    _register(userAddr, _userFixture(), _domainAuth(NAME_HASH, userAddr, nonce, block.timestamp + 1 days));

    // A second registration whose domain auth re-uses the same (global) nonce is rejected.
    AccountRegistry.User memory user2 = _userFixture2();
    vm.expectRevert(Errors.AccountRegistry__DomainNonceAlreadyUsed.selector);
    _register(userAddr2, user2, _domainAuth(NAME_HASH_2, userAddr2, nonce, block.timestamp + 1 days));
  }

  function test_register_revertsOnDomainAuthFromWrongSigner() public {
    (, uint256 malloryKey) = makeAddrAndKey("mallory");
    DomainAuth memory domainAuth = _domainAuthSignedBy(malloryKey, NAME_HASH, userAddr, 1, block.timestamp + 1 days);

    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    _register(userAddr, _userFixture(), domainAuth);
  }

  function test_register_revertsOnDomainAuthForDifferentNameHash() public {
    // Domain auth is for NAME_HASH_2, but the record claims NAME_HASH.
    DomainAuth memory domainAuth = _domainAuth(NAME_HASH_2, userAddr, 1, block.timestamp + 1 days);

    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    _register(userAddr, _userFixture(), domainAuth);
  }
}
