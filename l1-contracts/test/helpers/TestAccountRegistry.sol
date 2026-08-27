// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistry} from "@periphery/AccountRegistry.sol";

/// @dev Builds a bare `AccountRegistry` for tests that only need a valid registry to stand up a `Pool` and never
///      register or sweep a SIPA. Payment terms (fee token, beneficiary) and the 4337 account factory live in
///      `RegistrationController`, and SIPA authentication in `SIPAFactory`, not here — so any non-zero initial
///      resolver and factory satisfy the constructor.
function deployTestAccountRegistry(address owner) returns (AccountRegistry) {
  return new AccountRegistry(owner, owner, address(0xdead), address(0xfac7));
}
