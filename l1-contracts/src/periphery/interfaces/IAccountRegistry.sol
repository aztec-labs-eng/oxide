// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The registration surface of the `AccountRegistry`, split out so `RegistrationController` can bind the
///         registry without importing the full contract. The structs live here (not in `AccountRegistry`) to avoid
///         an import cycle: the registry implements this interface and the controller consumes it.
interface IAccountRegistry {
  /// @dev A secp256k1 public key.
  struct K1Point {
    uint256 x;
    uint256 y;
  }

  /// @dev A domain-owner authorization to claim a name hash. `signature` is a secp256k1 EIP-712
  ///      signature by `domainOwner` over a `NameClaim`; valid until `deadline`, single-use per `nonce`.
  struct DomainAuth {
    uint256 nonce;
    uint256 deadline;
    bytes signature;
  }

  /// @dev The user record a registration writes, plus the L2 note commitment the accompanying deposit credits.
  ///      There is no `owner` field: the owner is the account the controller's caller chain proves.
  struct RegistrationRecord {
    bytes32 nameHash;
    bytes32 l2Address;
    uint256 rollupVersion; // updated in tandem with l2Address
    K1Point publicKey;
    address resolver;
    bytes32 recipientCommitment;
  }

  /// @notice Address whose secp256k1 signature gates every name-hash claim.
  function domainOwner() external view returns (address);

  /// @notice The only contract allowed to call `writeRegistration`. The domain owner re-points it to roll the
  ///         registration flow without redeploying the registry.
  function registrationController() external view returns (address);

  /// @notice Creates the user record for `owner`. Callable only by the current `registrationController`, which
  ///         guarantees `owner` consented: only a call authorized by the owner account reaches the controller.
  function writeRegistration(address owner, RegistrationRecord calldata record, DomainAuth calldata domainAuth) external;
}
