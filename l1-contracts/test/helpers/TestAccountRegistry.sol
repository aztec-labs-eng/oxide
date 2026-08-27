// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";

/// @dev Builds an `AccountRegistry` with a placeholder factory, for tests that only need its SIPA implementations and
///      `isRegistrySIPA` (e.g. to stand up a `Pool`) and never register. The factory is nonzero so the constructor's
///      zero-address guard passes, and is a bare placeholder address — a real `OxideAccountFactory` would pull
/// WebAuthn
///      into the coverage compile. Payment terms (fee token, beneficiary) live in `RegistrationController`, not here.
function deployTestAccountRegistry(IVerifier verifier, address owner) returns (AccountRegistry) {
  return new AccountRegistry(verifier, owner, IOxideAccountFactory(address(0xFAC7)));
}
