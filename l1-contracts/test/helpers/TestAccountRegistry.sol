// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";

/// @dev Builds an `AccountRegistry` with a placeholder 4337 factory, for tests that only need a valid registry to
///      stand up a `Pool` and never register or sweep a SIPA. The factory is nonzero so the constructor's
///      zero-address guard passes, and is a bare placeholder address — a real `OxideAccountFactory` would pull
///      WebAuthn into the coverage compile. Payment terms (fee token, beneficiary) live in `RegistrationController`,
///      and SIPA authentication in `SIPAResolver`, not here.
function deployTestAccountRegistry(address owner) returns (AccountRegistry) {
  return new AccountRegistry(owner, IOxideAccountFactory(address(0xFAC7)));
}
