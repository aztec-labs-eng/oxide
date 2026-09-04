// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "../SIPABase.sol";

/// @dev Operator-signed registration terms: a per-registration `(fee, minDeposit)` schedule that overrides the terms
///      contract's immutable defaults. `signature` is a secp256k1 EIP-712 signature by the domain owner over a
///      `SignedTerms` bound to `(nameHash, owner)`; an empty `signature` means "no signed terms" and the immutable
///      schedule applies. Single-use per `nonce`, live until `deadline`. Separate from `DomainAuth` because a terms
///      override cannot ride the NameClaim, which is verified in ClaimFPC's circuit.
struct SignedTerms {
  uint256 fee;
  uint256 minDeposit;
  uint256 nonce;
  uint256 deadline;
  bytes signature;
}

/// @notice The payment policy a registration SIPA settles against during its sweep. Declared as a standalone interface
///         so `RegistrationSIPA` reaches `RegistrationController` without importing the concrete contract. The SIPA
///         reads the controller address from the registry its gateway trusts, so `register` only ever reaches the
///         controller the gateway blesses.
interface IRegistrationController {
  /// @notice The permanent `SIPAFactory` this controller authenticates clones against. `RegistrationRouter` deploys
  ///         its registration SIPA through it so the clone passes `register`'s caller check by construction.
  function SIPA_FACTORY() external view returns (address);

  /// @notice The registration-intent implementation this controller authenticates clones of.
  function REGISTRATION_SIPA_IMPLEMENTATION() external view returns (address);

  /// @notice Enforce the fee token and floor, resolve the beneficiary, persist the name through the registry, and
  ///         return the fund routing the SIPA base applies. Moves no tokens.
  function register(address token, uint256 balance, bytes calldata registrationData, bytes calldata proofs)
    external
    returns (SIPABase.Routing memory);
}
