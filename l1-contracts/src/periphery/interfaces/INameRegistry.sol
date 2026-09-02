// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @dev A domain-owner authorization to claim a name hash. `signature` is a secp256k1 EIP-712 signature by
///      `domainOwner` over a `NameClaim`; valid until `deadline`, single-use per `nonce`.
struct DomainAuth {
  uint256 nonce;
  uint256 deadline;
  bytes signature;
}

/// @notice The permanent name store and pointer root every other contract pins.
interface INameRegistry {
  function registrationController() external view returns (address);
  function accountMetadataRegistry() external view returns (address);
  function resolver() external view returns (address);
  function domainOwner() external view returns (address);

  function ownerOf(bytes32 nameHash) external view returns (address);
  function nameOf(address owner) external view returns (bytes32);

  /// @notice Bind a free `nameHash` to an owner that holds no name. Controller-only; consumes the NameClaim.
  function claimName(bytes32 nameHash, address owner, DomainAuth calldata domainAuth) external;

  /// @notice Move `owner` to a free `newNameHash`, releasing its current name. Controller-only; consumes the NameClaim.
  function changeName(address owner, bytes32 newNameHash, DomainAuth calldata domainAuth) external;
}
