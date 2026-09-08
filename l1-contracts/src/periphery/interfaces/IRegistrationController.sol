// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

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

/// @notice The payment policy a registration SIPA is checked against during its sweep. Declared as a standalone
///         interface so `RegistrationSIPA` reaches `RegistrationController` without importing the concrete contract.
///         The SIPA reads the controller address from the registry its pool trusts, so `register` only ever reaches
///         the controller the pool blesses. The controller verifies the payment the intent commits to; it never sets
///         it, so a swapped controller can refuse a sweep but cannot re-price or redirect one.
interface IRegistrationController {
  /// @notice The permanent `SIPAFactory` this controller authenticates clones against. `RegistrationRouter` deploys
  ///         its registration SIPA through it so the clone passes `register`'s caller check by construction.
  function SIPA_FACTORY() external view returns (address);

  /// @notice Enforce the fee token, verify the committed fee and beneficiary against the policy and the floor, and
  ///         persist the name and record through the registries. Moves no tokens and decides no routing: the SIPA
  ///         base pays exactly what `registrationData` commits.
  function register(address token, uint256 balance, bytes calldata registrationData, bytes calldata proofs) external;
}
