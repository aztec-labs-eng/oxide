// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {OxideAccountFactory} from "@periphery/OxideAccountFactory.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @dev Builds an `AccountRegistry` with placeholder registration wiring, for tests that only need its
///      `sipaImplementation` (e.g. to stand up a `Pool`) and never call `register`. The factory/beneficiary/fee-token
///      are nonzero so the constructor's zero-address guards pass; the fee constants are irrelevant here.
function deployTestAccountRegistry(IVerifier verifier, address owner) returns (AccountRegistry) {
  return new AccountRegistry(verifier, owner, new OxideAccountFactory(), address(0xDA1), IERC20(address(0xFEE)), 0, 0);
}
