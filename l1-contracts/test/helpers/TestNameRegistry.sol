// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {NameRegistry} from "@periphery/NameRegistry.sol";

/// @dev A bare `NameRegistry` for tests that only need a valid root to stand up a `Pool` and never sweep a SIPA.
function deployTestNameRegistry(address owner) returns (NameRegistry) {
  return new NameRegistry(owner, owner);
}
