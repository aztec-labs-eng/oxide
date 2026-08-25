// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistryTestBase} from "./AccountRegistryTestBase.sol";
import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {IAccountRegistry} from "@periphery/interfaces/IAccountRegistry.sol";
import {IExtendedResolver} from "@periphery/interfaces/IExtendedResolver.sol";
import {ISupportsInterface} from "@periphery/interfaces/ISupportsInterface.sol";
import {Errors} from "@periphery/Errors.sol";

contract RegistryConstructionTest is AccountRegistryTestBase {
  function test_constructorWiresVerifierAndDomainOwner() public view {
    assertEq(address(registry.verifier()), address(verifier));
    assertEq(registry.domainOwner(), domainOwner);
  }

  // ENSIP-10 clients discover wildcard resolvers via ERC-165.
  function test_supportsInterface() public view {
    assertTrue(registry.supportsInterface(type(IExtendedResolver).interfaceId));
    assertTrue(registry.supportsInterface(type(ISupportsInterface).interfaceId));
    assertFalse(registry.supportsInterface(0xffffffff));
    assertFalse(registry.supportsInterface(0xdeadbeef));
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
    IAccountRegistry.DomainAuth memory staleAuth =
      _domainAuth(NAME_HASH, userAddr, nextDomainNonce++, block.timestamp + 1 days);
    vm.expectRevert(Errors.AccountRegistry__InvalidDomainSignature.selector);
    vm.prank(userAddr);
    registry.userSignup(_userFixture(), staleAuth);
  }

  function test_newOwnerAuthorizesNameClaimsAfterHandover() public {
    _handover();

    IAccountRegistry.DomainAuth memory auth =
      _domainAuthSignedBy(newDomainOwnerKey, NAME_HASH, userAddr, nextDomainNonce++, block.timestamp + 1 days);
    vm.prank(userAddr);
    registry.userSignup(_userFixture(), auth);

    assertEq(registry.userByNameHash(NAME_HASH), userAddr);
  }
}
