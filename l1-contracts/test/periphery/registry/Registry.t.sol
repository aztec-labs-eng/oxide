// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {RegistryTestBase} from "./RegistryTestBase.sol";
import {IExtendedResolver} from "@periphery/interfaces/IExtendedResolver.sol";
import {ISupportsInterface} from "@periphery/interfaces/ISupportsInterface.sol";

contract RegistryConstructionTest is RegistryTestBase {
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
