// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @dev A domain-owner authorization to claim a name hash. `signature` is a secp256k1 EIP-712 signature by
///      `domainOwner` over a `NameClaim`; valid until `deadline`, single-use per `nonce`.
struct DomainAuth {
  uint256 nonce;
  uint256 deadline;
  bytes signature;
}

/// @notice The slice of `AccountRegistry` the registration path reaches without importing the registry contract. A
///         registration SIPA reads `registrationController` from the registry its deposit pool trusts;
/// `RegistrationController` reads `domainOwner` and drives the gated `registerUser`.
interface IAccountRegistry {
  /// @notice The blessed `RegistrationController` — the only caller `registerUser` accepts.
  function registrationController() external view returns (address);

  /// @notice The secp256k1 key that signs NameClaims (and, off this contract, registration terms).
  function domainOwner() external view returns (address);

  /// @notice The permanent CREATE2 deployer every SIPA of this environment commits to, and the authority the Pool's
  ///         sweep gate asks. One factory per registry; contracts pinning their own copy check it against this.
  function SIPA_FACTORY() external view returns (address);

  /// @notice Persist a registration: consume the NameClaim and write the identity record (`recordData` decodes to
  ///         `(address owner, AccountRegistry.User user)`; the `resolver` field is ignored and stamped with the
  ///         latest module). This is the only path that creates a user record. SIPA authentication, owner consent,
  ///         the payment policy, and the owner-account deploy live in `RegistrationController`, the only permitted
  ///         caller. Moves no tokens.
  function registerUser(bytes calldata recordData, DomainAuth calldata domainAuth) external;
}
