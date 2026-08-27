// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @dev A domain-owner authorization to claim a name hash. `signature` is a secp256k1 EIP-712 signature by
///      `domainOwner` over a `NameClaim`; valid until `deadline`, single-use per `nonce`.
struct DomainAuth {
  uint256 nonce;
  uint256 deadline;
  bytes signature;
}

/// @notice The slice of `AccountRegistry` the registration path reaches without importing the registry contract
///         (which would form a library-linking cycle: AccountRegistry -> SIPAFactory library -> SIPABase). A
///         registration SIPA reads `registrationController` from the registry its deposit pool trusts;
/// `RegistrationController` reads `domainOwner`/`registrationSIPAImplementation` and drives the gated
/// `writeRegistration`.
interface IAccountRegistry {
  /// @notice The blessed `RegistrationController` — the only caller `writeRegistration` accepts.
  function registrationController() external view returns (address);

  /// @notice The registration-intent logic contract; `RegistrationController` re-derives a caller SIPA's clone address
  ///         against it to authenticate a genuine registration SIPA.
  function registrationSIPAImplementation() external view returns (address);

  /// @notice The secp256k1 key that signs NameClaims (and, off this contract, registration terms).
  function domainOwner() external view returns (address);

  /// @notice Persist a registration: verify consent, consume the NameClaim, write the record, and deploy the owner's
  ///         4337 account. Payment policy (fee token, floor, beneficiary, signed terms) lives in
  /// `RegistrationController`, which is the only permitted caller. Moves no tokens.
  function writeRegistration(
    bytes calldata registrationData,
    bytes calldata consentSig,
    DomainAuth calldata domainAuth
  ) external;
}
