// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountRegistry} from "@periphery/AccountRegistry.sol";
import {DepositSIPA} from "@periphery/DepositSIPA.sol";
import {IOxideAccountFactory} from "@periphery/interfaces/IOxideAccountFactory.sol";
import {IVerifier} from "@aztec/core/interfaces/IVerifier.sol";

address constant PLACEHOLDER_ACCOUNT_FACTORY = address(0xFAC7);

function deployTestAccountRegistry(IVerifier verifier, address owner) returns (AccountRegistry) {
  return
    new AccountRegistry(verifier, owner, IOxideAccountFactory(PLACEHOLDER_ACCOUNT_FACTORY), address(new DepositSIPA()));
}
