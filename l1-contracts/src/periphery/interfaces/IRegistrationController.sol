// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {SIPABase} from "../SIPABase.sol";

/// @dev Operator-signed registration terms: a per-registration `(fee, minDeposit)` schedule that overrides the
///      controller's immutable defaults.
///      - `signature`: an EIP-712 signature by the domain owner over the terms, bound to `(nameHash, owner)`.
///      - The intent commits to the terms through its `termsCommitment` (the terms' EIP-712 struct hash, without the
///        domain), so the sweeper cannot ignore or change them. A zero commitment selects the default schedule and
///        rejects any presented terms.
///      - Single-use per `nonce`, live until `deadline`. A deadline that passes before the sweep leaves the funded
///        SIPA permanently unregisterable (the deposit exits only through the SIPA's recovery key), so the operator
///        must sign generous deadlines.
///      - Separate from `DomainAuth`: a terms override cannot ride the NameClaim, which ClaimFPC's circuit verifies.
struct SignedTerms {
  uint256 fee;
  uint256 minDeposit;
  uint256 nonce;
  uint256 deadline;
  bytes signature;
}

/// @notice The payment policy a registration SIPA settles against during its sweep. Declared as a standalone interface
///         so `RegistrationSIPA` reaches `RegistrationController` without importing the concrete contract. The SIPA
///         reads the controller address from the registry its pool trusts, so `register` only ever reaches the
///         controller the pool blesses.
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
