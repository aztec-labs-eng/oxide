// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {AccountMetadataRegistry} from "../AccountMetadataRegistry.sol";
import {DomainAuth} from "./INameRegistry.sol";

struct SignedTerms {
  uint256 fee;
  uint256 minDeposit;
  uint256 nonce;
  uint256 deadline;
  bytes signature;
}

struct Registration {
  address owner;
  bytes32 nameHash;
  AccountMetadataRegistry.UserRecord record;
  address token;
  uint256 balanceAfterBeneficiaryFee;
  uint256 fee;
  uint256 sweepTip;
}

interface IRegistrationController {
  function register(Registration calldata registration, DomainAuth calldata domainAuth, SignedTerms calldata terms)
    external;
}
