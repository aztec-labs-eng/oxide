// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "../SIPABase.sol";

/// @dev An operator fee waiver. `signature` is a secp256k1 EIP-712 signature by the domain owner over a `FeeWaiver`;
///      an empty `signature` means "no waiver" and the registration pays the fee. Single-use per `nonce`, live until
///      `deadline`. Separate from `DomainAuth` because a waiver flag cannot ride the NameClaim, which is verified in
///      ClaimFPC's circuit.
struct FeeWaiver {
  uint256 nonce;
  uint256 deadline;
  bytes signature;
}

/// @notice The payment policy a registration SIPA settles against during its sweep. Declared as a standalone interface
///         so `RegistrationSIPA` reaches `RegistrationController` without importing the concrete contract. The SIPA
///         reads the controller address from the registry its pool trusts, so `register` only ever reaches the
///         controller the pool blesses.
interface IRegistrationController {
  /// @notice Enforce the fee token and floor, resolve the beneficiary, persist the name through the registry, and
  ///         return the fund routing the SIPA base applies. Moves no tokens.
  function register(address token, uint256 balance, bytes calldata registrationData, bytes calldata proofs)
    external
    returns (SIPABase.Routing memory);
}
