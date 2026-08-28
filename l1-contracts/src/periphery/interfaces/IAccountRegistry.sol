// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @dev A domain-owner authorization to claim a name hash.
struct DomainAuth {
  uint256 nonce;
  uint256 deadline;
  bytes signature;
}

struct UserIdentity {
  bytes32 nameHash;
  bytes32 activeProfileId;
}

struct OpaqueRecord {
  uint64 revision;
  bytes data;
}

struct ProfileDefinition {
  address module;
  bytes32 moduleCodeHash;
  uint32 maxUserRecordBytes;
  uint32 maxOperatorRecordBytes;
  uint64 validationGasLimit;
  uint64 resolutionGasLimit;
  bool resolutionEnabled;
}

struct SIPAImplementation {
  address factory;
  bytes32 implementationCodeHash;
  bool enabled;
}

interface IAccountRegistry {
  function registrationController() external view returns (address);
  function domainOwner() external view returns (address);
  function resolverRouter() external view returns (address);

  function registerUser(bytes calldata recordData, DomainAuth calldata domainAuth) external;

  function getUser(address userAddress) external view returns (UserIdentity memory);
  function getUserByNameHash(bytes32 nameHash) external view returns (address userAddress, UserIdentity memory identity);
  function getUserProfileRecord(address user, bytes32 profileId) external view returns (OpaqueRecord memory);
  function getOperatorProfileRecord(address operator, bytes32 profileId) external view returns (OpaqueRecord memory);
  function getProfile(bytes32 profileId) external view returns (ProfileDefinition memory);
  function getSIPAImplementation(address implementation) external view returns (SIPAImplementation memory);
}
