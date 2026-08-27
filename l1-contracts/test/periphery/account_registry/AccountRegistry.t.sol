// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DomainAuth} from "@periphery/interfaces/IAccountRegistry.sol";
import {Resolver} from "@periphery/Resolver.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Errors} from "@periphery/Errors.sol";

contract RegistryConstructionTest is AccountRegistryTestBase {
  function test_constructorWiresOwnerAndDomainOwner() public view {
    assertEq(registry.owner(), registryOwner);
    assertEq(registry.domainOwner(), domainOwner);
  }

  function test_constructorStampsInitialResolver() public view {
    assertEq(registry.latestResolver(), address(resolver));
  }

  function test_constructorRevertsOnZeroResolver() public {
    vm.expectRevert(Errors.AccountRegistry__ZeroResolver.selector);
    new AccountRegistry(registryOwner, domainOwner, address(0));
  }
}

contract DomainOwnerRotationTest is AccountRegistryTestBase {
  address internal newDomainOwner;
  uint256 internal newDomainOwnerKey;

  function setUp() public override {
    super.setUp();
    (newDomainOwner, newDomainOwnerKey) = makeAddrAndKey("newDomainOwner");
  }

  function _rotate() internal {
    vm.prank(registryOwner);
    registry.updateDomainOwner(newDomainOwner);
  }

  function test_updateDomainOwnerChangesSignerAndEmits() public {
    vm.expectEmit(address(registry));
    emit AccountRegistry.DomainOwnerUpdated(domainOwner, newDomainOwner);
    vm.prank(registryOwner);
    registry.updateDomainOwner(newDomainOwner);

    assertEq(registry.domainOwner(), newDomainOwner);
  }

  // The hot signing key must not be able to rotate itself — only the cold owner key rotates it.
  function test_updateDomainOwnerRevertsForDomainOwner() public {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, domainOwner));
    vm.prank(domainOwner);
    registry.updateDomainOwner(newDomainOwner);
  }

  function test_updateDomainOwnerRevertsForStranger() public {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, newDomainOwner));
    vm.prank(newDomainOwner);
    registry.updateDomainOwner(newDomainOwner);
  }

  function test_previousSignerAuthsStopValidatingAfterRotation() public {
    _rotate();

    DomainAuth memory staleAuth = _domainAuth(NAME_HASH, userAddr, nextDomainNonce++, block.timestamp + 1 days);
    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    vm.prank(registrationControllerAddr);
    registry.registerUser(abi.encode(userAddr, _userFixture()), staleAuth);
  }

  function test_newSignerAuthorizesNameClaimsAfterRotation() public {
    _rotate();

    DomainAuth memory auth =
      _domainAuthSignedBy(newDomainOwnerKey, NAME_HASH, userAddr, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(registrationControllerAddr);
    registry.registerUser(abi.encode(userAddr, _userFixture()), auth);

    assertEq(registry.userByNameHash(NAME_HASH), userAddr);
  }
}

contract ResolverUpdateTest is AccountRegistryTestBase {
  bytes internal name = hex"05616c696365056f7869646503657468";
  bytes internal data;

  function setUp() public override {
    super.setUp();
    _registerDefaultResolverOperator();
    _registerDefaultUser();
    data = abi.encodeWithSelector(ADDR_SELECTOR, NAME_HASH);
  }

  function _newModule() internal returns (Resolver) {
    return new Resolver(registry, sipaFactory, verifier);
  }

  /// @dev The OffchainLookup a working module emits for the canonical fixture name, sender-bound to `module`.
  function _expectOffchainLookup(Resolver module) internal {
    string[] memory urls = new string[](1);
    urls[0] = RESOLVER_OPERATOR_URL;
    bytes memory callData = abi.encodeWithSelector(Resolver.resolve.selector, name, data);
    vm.expectRevert(
      abi.encodeWithSelector(
        Resolver.OffchainLookup.selector,
        address(module),
        urls,
        callData,
        Resolver.resolveWithProof.selector,
        abi.encode(NAME_HASH)
      )
    );
  }

  // ─── operator side: single latest-module slot ───

  // Owner-gated, not domain-owner-gated: the hot signing key must not be able to move the module.
  function test_updateResolverRevertsForNonOwner() public {
    vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, domainOwner));
    vm.prank(domainOwner);
    registry.updateResolver(makeAddr("newModule"));
  }

  function test_updateResolverSetsLatestAndEmits() public {
    address newModule = makeAddr("newModule");

    vm.expectEmit(address(registry));
    emit AccountRegistry.ResolverUpdated(address(resolver), newModule);
    vm.prank(registryOwner);
    registry.updateResolver(newModule);

    assertEq(registry.latestResolver(), newModule);
  }

  function test_updateResolverRevertsOnZero() public {
    vm.expectRevert(Errors.AccountRegistry__ZeroResolver.selector);
    vm.prank(registryOwner);
    registry.updateResolver(address(0));
  }

  // A superseded module keeps resolving after the latest moves — it is stateless and reads the registry directly.
  function test_oldModuleStillResolvesAfterLatestMoves() public {
    Resolver newModule = _newModule();
    vm.prank(registryOwner);
    registry.updateResolver(address(newModule));

    _expectOffchainLookup(resolver);
    resolver.resolve(name, data);
  }

  // A newly set module resolves against the existing records with no migration: the records live in the
  // registry, not in the module.
  function test_updatedModuleResolvesExistingRecords() public {
    Resolver newModule = _newModule();
    vm.prank(registryOwner);
    registry.updateResolver(address(newModule));

    _expectOffchainLookup(newModule);
    newModule.resolve(name, data);
  }

  // ─── user side: per-record module choice ───

  function test_registrationStampsLatestWhenUnset() public view {
    assertEq(registry.getUser(userAddr).resolver, address(resolver));
  }

  function test_updateUserResolverRefreshesToLatestAndEmits() public {
    // The user cannot pick a module: the refresh always stamps the operator's current `latestResolver`.
    Resolver newModule = _newModule();
    vm.prank(registryOwner);
    registry.updateResolver(address(newModule));

    AccountRegistry.User memory expected = registry.getUser(userAddr);
    expected.resolver = address(newModule);

    vm.expectEmit(address(registry));
    emit AccountRegistry.UserUpdated(userAddr, expected);
    vm.prank(userAddr);
    registry.updateUserResolver();

    assertEq(registry.getUser(userAddr).resolver, address(newModule));
  }

  function test_updateUserResolverRevertsWithoutRecord() public {
    vm.expectRevert(Errors.AccountRegistry__UserNotFound.selector);
    vm.prank(makeAddr("noRecord"));
    registry.updateUserResolver();
  }

  // An existing record is stamped at registration and unaffected when the operator moves the latest module.
  function test_existingUserUnaffectedByLatestMove() public {
    vm.prank(registryOwner);
    registry.updateResolver(makeAddr("newModule"));

    assertEq(registry.getUser(userAddr).resolver, address(resolver));
  }
}
