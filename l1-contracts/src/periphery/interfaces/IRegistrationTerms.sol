// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "../SIPABase.sol";

interface IRegistrationTerms {
  function register(address token, uint256 balance, bytes calldata registrationData, bytes calldata proofs)
    external
    returns (SIPABase.Routing memory);
}
