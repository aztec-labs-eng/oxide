// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DomainAuth} from "@periphery/interfaces/IAccountRegistry.sol";
import {SIPAResolver} from "@periphery/SIPAResolver.sol";
import {Errors} from "@periphery/Errors.sol";

contract RegistryConstructionTest is AccountRegistryTestBase {
  function test_constructorWiresDomainOwner() public view {
    assertEq(registry.domainOwner(), domainOwner);
  }

  function test_freshRegistryHasNoSIPAResolvers() public {
    AccountRegistry fresh = new AccountRegistry(domainOwner, accountFactory);
    assertEq(fresh.defaultSIPAResolver(), address(0));
    assertEq(fresh.getSIPAResolvers().length, 0);
  }
}

contract DomainOwnershipTransferTest is AccountRegistryTestBase {
  address internal newDomainOwner;
  uint256 internal newDomainOwnerKey;

  function setUp() public override {
    super.setUp();
    (newDomainOwner, newDomainOwnerKey) = makeAddrAndKey("newDomainOwner");
  }

  function _handover() internal {
    vm.prank(domainOwner);
    registry.transferDomainOwnership(newDomainOwner);
  }

  function test_transferChangesOwner() public {
    vm.prank(domainOwner);
    registry.transferDomainOwnership(newDomainOwner);

    assertEq(registry.domainOwner(), newDomainOwner);
  }

  function test_transferRevertsForNonOwner() public {
    vm.expectRevert(Errors.AccountRegistry__NotDomainOwner.selector);
    vm.prank(newDomainOwner);
    registry.transferDomainOwnership(newDomainOwner);
  }

  function test_previousOwnerLosesRoleAfterHandover() public {
    _handover();

    vm.expectRevert(Errors.AccountRegistry__NotDomainOwner.selector);
    vm.prank(domainOwner);
    registry.transferDomainOwnership(domainOwner);

    // Auths signed by the previous owner stop validating.
    DomainAuth memory staleAuth = _domainAuth(NAME_HASH, userAddr, nextDomainNonce++, block.timestamp + 1 days);
    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    vm.prank(userAddr);
    registry.userSignup(_userFixture(), staleAuth);
  }

  function test_newOwnerAuthorizesNameClaimsAfterHandover() public {
    _handover();

    DomainAuth memory auth =
      _domainAuthSignedBy(newDomainOwnerKey, NAME_HASH, userAddr, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(userAddr);
    registry.userSignup(_userFixture(), auth);

    assertEq(registry.userByNameHash(NAME_HASH), userAddr);
  }
}

contract SIPAResolverListTest is AccountRegistryTestBase {
  bytes internal name = hex"05616c696365056f7869646503657468";
  bytes internal data;

  event SIPAResolverAdded(address sipaResolver);
  event DefaultSIPAResolverChange(address oldDefaultSIPAResolver, address newDefaultSIPAResolver);
  event UserSIPAResolverChange(address indexed userAddress, address oldSIPAResolver, address newSIPAResolver);

  function setUp() public override {
    super.setUp();
    _signupDefaultResolverOperator();
    _signupDefaultUser();
    data = abi.encodeWithSelector(ADDR_SELECTOR, NAME_HASH);
  }

  function _newModule() internal returns (SIPAResolver) {
    return new SIPAResolver(registry, sipaFactory, verifier);
  }

  /// @dev The OffchainLookup a working module emits for the canonical fixture name, sender-bound to `module`.
  function _expectOffchainLookup(SIPAResolver module) internal {
    string[] memory urls = new string[](1);
    urls[0] = RESOLVER_OPERATOR_URL;
    bytes memory callData = abi.encodeWithSelector(SIPAResolver.resolve.selector, name, data);
    vm.expectRevert(
      abi.encodeWithSelector(
        SIPAResolver.OffchainLookup.selector,
        address(module),
        urls,
        callData,
        SIPAResolver.resolveWithProof.selector,
        abi.encode(NAME_HASH)
      )
    );
  }

  // ─── operator side: append-only list + member-constrained default ───

  function test_addSIPAResolverRevertsForNonDomainOwner() public {
    vm.expectRevert(Errors.AccountRegistry__NotDomainOwner.selector);
    vm.prank(makeAddr("mallory"));
    registry.addSIPAResolver(makeAddr("newModule"));
  }

  function test_addSIPAResolverAppendsAndBecomesDefault() public {
    address newModule = makeAddr("newModule");

    vm.expectEmit(address(registry));
    emit SIPAResolverAdded(newModule);
    vm.expectEmit(address(registry));
    emit DefaultSIPAResolverChange(address(sipaResolver), newModule);
    vm.prank(domainOwner);
    registry.addSIPAResolver(newModule);

    assertEq(registry.defaultSIPAResolver(), newModule);
    assertTrue(registry.isSIPAResolver(newModule));
    // Append-only: the previous module stays listed — no code path removes an entry.
    assertTrue(registry.isSIPAResolver(address(sipaResolver)));
    address[] memory listed = registry.getSIPAResolvers();
    assertEq(listed.length, 2);
    assertEq(listed[0], address(sipaResolver));
    assertEq(listed[1], newModule);
  }

  function test_addSIPAResolverRevertsOnDuplicate() public {
    vm.expectRevert(
      abi.encodeWithSelector(Errors.AccountRegistry__SIPAResolverAlreadyAdded.selector, address(sipaResolver))
    );
    vm.prank(domainOwner);
    registry.addSIPAResolver(address(sipaResolver));
  }

  function test_setDefaultSIPAResolverRevertsForNonDomainOwner() public {
    vm.expectRevert(Errors.AccountRegistry__NotDomainOwner.selector);
    vm.prank(makeAddr("mallory"));
    registry.setDefaultSIPAResolver(address(sipaResolver));
  }

  function test_setDefaultSIPAResolverRevertsOnUnlistedModule() public {
    address ghost = makeAddr("ghostModule");
    vm.expectRevert(abi.encodeWithSelector(Errors.AccountRegistry__UnknownSIPAResolver.selector, ghost));
    vm.prank(domainOwner);
    registry.setDefaultSIPAResolver(ghost);
  }

  // Rollback: the default can move back to any listed module without anything being delisted.
  function test_setDefaultSIPAResolverRollsBackToListedModule() public {
    vm.startPrank(domainOwner);
    registry.addSIPAResolver(makeAddr("newModule"));

    vm.expectEmit(address(registry));
    emit DefaultSIPAResolverChange(makeAddr("newModule"), address(sipaResolver));
    registry.setDefaultSIPAResolver(address(sipaResolver));
    vm.stopPrank();

    assertEq(registry.defaultSIPAResolver(), address(sipaResolver));
    assertEq(registry.getSIPAResolvers().length, 2);
  }

  // The old module keeps resolving after the default moves — it is stateless and reads the registry directly.
  function test_oldModuleStillResolvesAfterDefaultMoves() public {
    SIPAResolver newModule = _newModule();
    vm.prank(domainOwner);
    registry.addSIPAResolver(address(newModule));

    _expectOffchainLookup(sipaResolver);
    sipaResolver.resolve(name, data);
  }

  // A newly added module resolves against the existing records with no migration: the records live in the
  // registry, not in the module.
  function test_addedModuleResolvesExistingRecords() public {
    SIPAResolver newModule = _newModule();
    vm.prank(domainOwner);
    registry.addSIPAResolver(address(newModule));

    _expectOffchainLookup(newModule);
    newModule.resolve(name, data);
  }

  // ─── user side: per-record module choice ───

  function test_signupStampsDefaultWhenUnset() public view {
    assertEq(registry.getUser(userAddr).sipaResolver, address(sipaResolver));
  }

  function test_updateUserSIPAResolverSetsModuleAndEmits() public {
    // Unrestricted beyond non-zero: the user's choice need not be a listed module.
    address pinned = makeAddr("myOwnModule");

    vm.expectEmit(address(registry));
    emit UserSIPAResolverChange(userAddr, address(sipaResolver), pinned);
    vm.prank(userAddr);
    registry.updateUserSIPAResolver(pinned);

    assertEq(registry.getUser(userAddr).sipaResolver, pinned);
  }

  function test_updateUserSIPAResolverRevertsWithoutRecord() public {
    vm.expectRevert(Errors.AccountRegistry__UserNotFound.selector);
    vm.prank(makeAddr("noRecord"));
    registry.updateUserSIPAResolver(makeAddr("module"));
  }

  function test_updateUserSIPAResolverRevertsOnZero() public {
    vm.expectRevert(Errors.AccountRegistry__ZeroSIPAResolver.selector);
    vm.prank(userAddr);
    registry.updateUserSIPAResolver(address(0));
  }

  // An existing record is stamped at signup and unaffected when the operator moves the default.
  function test_existingUserUnaffectedByDefaultMove() public {
    vm.prank(domainOwner);
    registry.addSIPAResolver(makeAddr("newModule"));

    assertEq(registry.getUser(userAddr).sipaResolver, address(sipaResolver));
  }
}
