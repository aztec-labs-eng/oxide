// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @title IENSRegistry
/// @notice The ENS registry: the owner, resolver and TTL of every node, and the calls that change them.
interface IENSRegistry {
  /// @notice Emitted when a subnode's owner is set.
  event NewOwner(bytes32 indexed node, bytes32 indexed label, address owner);

  /// @notice Emitted when a node's owner changes.
  event Transfer(bytes32 indexed node, address owner);

  /// @notice Emitted when a node's resolver changes.
  event NewResolver(bytes32 indexed node, address resolver);

  /// @notice Emitted when a node's TTL changes.
  event NewTTL(bytes32 indexed node, uint64 ttl);

  /// @notice Emitted when an owner grants or revokes an operator.
  event ApprovalForAll(address indexed owner, address indexed operator, bool approved);

  /// @notice Set a node's owner, resolver and TTL in one call.
  /// @param node Node to write.
  /// @param owner New owner.
  /// @param resolver New resolver.
  /// @param ttl New TTL, in seconds.
  function setRecord(bytes32 node, address owner, address resolver, uint64 ttl) external;

  /// @notice Set the owner, resolver and TTL of the subnode `label` of `node`.
  /// @param node Parent node.
  /// @param label Hash of the label under it.
  /// @param owner New owner.
  /// @param resolver New resolver.
  /// @param ttl New TTL, in seconds.
  function setSubnodeRecord(bytes32 node, bytes32 label, address owner, address resolver, uint64 ttl) external;

  /// @notice Set the owner of the subnode `label` of `node`.
  /// @param node Parent node.
  /// @param label Hash of the label under it.
  /// @param owner New owner.
  /// @return The subnode.
  function setSubnodeOwner(bytes32 node, bytes32 label, address owner) external returns (bytes32);

  /// @notice Set a node's resolver.
  /// @param node Node to write.
  /// @param resolver New resolver.
  function setResolver(bytes32 node, address resolver) external;

  /// @notice Transfer a node to a new owner.
  /// @param node Node to write.
  /// @param owner New owner.
  function setOwner(bytes32 node, address owner) external;

  /// @notice Set a node's TTL.
  /// @param node Node to write.
  /// @param ttl New TTL, in seconds.
  function setTTL(bytes32 node, uint64 ttl) external;

  /// @notice Grant or revoke an operator over every node the caller owns.
  /// @param operator Address to grant or revoke.
  /// @param approved True to grant.
  function setApprovalForAll(address operator, bool approved) external;

  /// @notice Owner of `node`.
  function owner(bytes32 node) external view returns (address);

  /// @notice Resolver of `node`.
  function resolver(bytes32 node) external view returns (address);

  /// @notice TTL of `node`, in seconds.
  function ttl(bytes32 node) external view returns (uint64);

  /// @notice Whether `node` has ever been written.
  function recordExists(bytes32 node) external view returns (bool);

  /// @notice Whether `operator` may act on every node `owner` owns.
  function isApprovedForAll(address owner, address operator) external view returns (bool);
}
