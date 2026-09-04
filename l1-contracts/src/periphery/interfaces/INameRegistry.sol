// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @dev A domain-owner authorization to claim a name hash. `signature` is a secp256k1 EIP-712 signature by
///      `domainOwner` over a `NameClaim`; valid until `deadline`, single-use per `nonce`.
struct DomainAuth {
  uint256 nonce;
  uint256 deadline;
  bytes signature;
}

interface INameRegistry {
  function registrationController() external view returns (address);
  function accountMetadataRegistry() external view returns (address);
  function resolver() external view returns (address);
  function domainOwner() external view returns (address);

  /// @notice The one fee store every SIPA is charged by. One per deployment, shared across portal rolls.
  function depositFeeStore() external view returns (address);

  /// @notice The deposit pool serving `rollupVersion`, or zero where no pool is registered for it. A SIPA names a
  ///         rollup version and the pool follows from it, so no SIPA carries a pool address of its own.
  function depositPoolFor(uint256 rollupVersion) external view returns (address);

  function ownerOf(bytes32 nameHash) external view returns (address);
  function nameOf(address owner) external view returns (bytes32);

  /// @notice Bind a free `nameHash` to an owner that holds no name. Controller-only; consumes the NameClaim.
  function claimName(bytes32 nameHash, address owner, DomainAuth calldata domainAuth) external;

  /// @notice Move `owner` to a free `newNameHash`, releasing its current name. Controller-only; consumes the NameClaim.
  function changeName(address owner, bytes32 newNameHash, DomainAuth calldata domainAuth) external;
}
