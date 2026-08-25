// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "../SIPABase.sol";

struct FeeWaiver {
  uint256 nonce;
  uint256 deadline;
  bytes signature;
}

interface IRegistrationTerms {
  function register(address token, uint256 balance, bytes calldata registrationData, bytes calldata proofs)
    external
    returns (SIPABase.Routing memory);
}
