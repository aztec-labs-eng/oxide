// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @dev A domain-owner authorization to claim a name hash. `signature` is a secp256k1 EIP-712 signature by
///      `domainOwner` over a `NameClaim`; valid until `deadline`, single-use per `nonce`.
struct DomainAuth {
  uint256 nonce;
  uint256 deadline;
  bytes signature;
}

/// @dev An operator fee waiver. `signature` is a secp256k1 EIP-712 signature by `domainOwner` over a `FeeWaiver`; an
///      empty `signature` means "no waiver" and the registration pays the fee. Single-use per `nonce`, live until
///      `deadline`. Separate from `DomainAuth` because a waiver flag cannot ride the NameClaim — that struct is
///      verified in ClaimFPC's circuit.
struct FeeWaiver {
  uint256 nonce;
  uint256 deadline;
  bytes signature;
}

/// @notice The slice of `AccountRegistry` a registration SIPA calls during its sweep. Declared as a standalone
///         interface so `SIPA` reaches the registry without importing the registry contract, which would form a
///         library-linking cycle (AccountRegistry -> SIPAFactory library -> SIPA).
interface IAccountRegistry {
  function register(
    address token,
    bytes calldata registrationData,
    bytes calldata consentSig,
    DomainAuth calldata domainAuth,
    FeeWaiver calldata feeWaiver
  ) external;

  function REGISTRATION_FEE() external view returns (uint256);
}
