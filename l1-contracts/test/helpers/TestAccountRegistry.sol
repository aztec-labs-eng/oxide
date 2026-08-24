// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev Builds an `AccountRegistry` with placeholder registration wiring, for tests that only need its SIPA
///      implementations and `isRegistrySIPA` (e.g. to stand up a `Pool`) and never call `register`. The
///      factory/beneficiary/fee-token are nonzero so the constructor's zero-address guards pass; the fee constants are
///      irrelevant here. The factory is a bare placeholder address — a real `OxideAccountFactory` would pull WebAuthn
///      into the coverage compile.
function deployTestAccountRegistry(IVerifier verifier, address owner) returns (AccountRegistry) {
  return new AccountRegistry(
    verifier, owner, IOxideAccountFactory(address(0xFAC7)), address(0xDA1), IERC20(address(0xFEE)), 0, 0
  );
}
