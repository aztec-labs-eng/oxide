// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The domain owner's authorization to take a name.
/// @dev An EIP-712 secp256k1 signature by `domainOwner` over a `NameClaim`. The registry ignores it entirely while
///      it has no domain owner set.
struct DomainAuth {
  /// @notice Single-use nonce; a claim spends it.
  uint256 nonce;
  /// @notice Last timestamp the signature may be used.
  uint256 deadline;
  /// @notice The domain owner's signature.
  bytes signature;
}

/// @title INameRegistry
/// @notice Who owns which name, and the pointers the rest of the periphery follows to reach the contracts that
///         serve those names.
interface INameRegistry {
  /// @notice The only contract allowed to claim and change names here.
  function registrationController() external view returns (address);

  /// @notice Registry holding the account records resolution reads.
  function accountMetadataRegistry() external view returns (address);

  /// @notice Resolver serving the names registered here.
  function resolver() external view returns (address);

  /// @notice Signer of the `DomainAuth` a claim presents. Zero turns the check off.
  function domainOwner() external view returns (address);

  /// @notice Owner of `nameHash`, or zero if it is unclaimed.
  function ownerOf(bytes32 nameHash) external view returns (address);

  /// @notice Name hash `owner` holds, or zero if it holds none.
  function nameOf(address owner) external view returns (bytes32);

  /// @notice Bind an unclaimed `nameHash` to an owner that holds no name.
  /// @dev Controller-only, and spends the nonce in `domainAuth`. One name per owner: reverts if either side is
  ///      already taken.
  /// @param nameHash Name being claimed.
  /// @param owner Address that will hold it.
  /// @param domainAuth The domain owner's authorization.
  function claimName(bytes32 nameHash, address owner, DomainAuth calldata domainAuth) external;

  /// @notice Move `owner` to an unclaimed `newNameHash`, releasing the name it holds now.
  /// @dev Controller-only, and spends the nonce in `domainAuth`. Reverts if `newNameHash` is taken or `owner` holds
  ///      no name yet.
  /// @param owner Address being moved.
  /// @param newNameHash Name it will hold.
  /// @param domainAuth The domain owner's authorization.
  function changeName(address owner, bytes32 newNameHash, DomainAuth calldata domainAuth) external;
}
