// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice Operator-signed terms for one registration, replacing the controller's own price schedule.
/// @dev An EIP-712 secp256k1 signature by the domain owner over a `SignedTerms` bound to `(nameHash, owner)`. An
///      empty `signature` means no override, and the controller's immutable schedule applies. Kept separate from
///      `DomainAuth` because a price override cannot ride the NameClaim, which is verified inside ClaimFPC's
///      circuit.
struct SignedTerms {
  /// @notice Fee this registration charges.
  uint256 fee;
  /// @notice Least that must bridge to L2 after the fee.
  uint256 minDeposit;
  /// @notice Single-use nonce; a registration spends it.
  uint256 nonce;
  /// @notice Last timestamp the signature may be used.
  uint256 deadline;
  /// @notice The domain owner's signature.
  bytes signature;
}

/// @title IRegistrationController
/// @notice The payment policy a registration SIPA is checked against while it is swept. Declared on its own so
///         `RegistrationSIPA` can reach the controller without importing it.
/// @dev The controller verifies the payment the intent already commits to and writes the registries. It moves no
///      tokens and picks no recipients, so replacing it can refuse a sweep but cannot re-price or redirect one.
interface IRegistrationController {
  /// @notice The SIPA factory this controller authenticates its callers against.
  /// @dev Exposed so a router deploys its registration SIPA through the same factory the caller check re-derives
  ///      against.
  function SIPA_FACTORY() external view returns (address);

  /// @notice Check the registration `registrationData` commits to, and record the name and the account record.
  /// @dev Callable only by a registration SIPA of the factory above whose committed intent hashes to
  ///      `registrationData`. Reverts when `token` is not the fee token, when the committed fee or beneficiary
  ///      fails the policy, or when too little would bridge to L2 after the fee.
  /// @param token Token the SIPA is being swept in.
  /// @param balance Balance the SIPA holds, fee included.
  /// @param registrationData The committed intent: the account record plus the payment it commits to.
  /// @param proofs Authorizations that are checked but not committed to: the consent signature, `DomainAuth` and
  ///        `SignedTerms`.
  function register(address token, uint256 balance, bytes calldata registrationData, bytes calldata proofs) external;
}
