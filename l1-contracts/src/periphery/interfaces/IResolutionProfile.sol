// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The registry state that one CCIP query binds from request through callback.
struct ResolutionSnapshot {
  bytes32 nameHash;
  address owner;
  bytes32 profileId;
  uint64 userRevision;
  address resolverOperator;
  uint64 operatorRevision;
  bytes32 queryHash;
}

bytes4 constant USER_RECORD_MAGIC = bytes4(keccak256("oxide.resolution.user.record.valid"));
bytes4 constant OPERATOR_RECORD_MAGIC = bytes4(keccak256("oxide.resolution.operator.record.valid"));

/// @notice One immutable resolution protocol behind the curve-neutral account registry.
interface IResolutionProfile {
  function profileId() external pure returns (bytes32);

  function validateUserRecord(address user, bytes calldata data) external view returns (bytes4 magic);

  function validateOperatorRecord(address operator, bytes calldata data) external view returns (bytes4 magic);

  function resolverOperator(bytes calldata userData) external pure returns (address operator);

  function prepareQuery(
    ResolutionSnapshot calldata snapshot,
    bytes calldata name,
    bytes calldata resolverCall,
    bytes calldata userData,
    bytes calldata operatorData
  ) external view returns (string[] memory urls, bytes memory request, bytes memory context);

  function resolveWithProof(
    ResolutionSnapshot calldata snapshot,
    bytes calldata response,
    bytes calldata context,
    bytes calldata userData,
    bytes calldata operatorData
  ) external view returns (bytes memory result);
}
