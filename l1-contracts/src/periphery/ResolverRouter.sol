// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {
  IAccountRegistry,
  UserIdentity,
  OpaqueRecord,
  ProfileDefinition,
  SIPAImplementation
} from "./interfaces/IAccountRegistry.sol";
import {IExtendedResolver} from "./interfaces/IExtendedResolver.sol";
import {IResolver} from "./interfaces/IResolver.sol";
import {IResolutionProfile, ResolutionSnapshot} from "./interfaces/IResolutionProfile.sol";
import {SupportsInterface} from "./SupportsInterface.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Errors} from "@periphery/Errors.sol";

/// @notice The stable ENSIP-10 and EIP-3668 entry point for all immutable resolution profiles.
contract ResolverRouter is IExtendedResolver, IResolver, SupportsInterface {
  error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);

  IAccountRegistry public immutable REGISTRY;

  constructor(IAccountRegistry registry) {
    require(address(registry) != address(0), Errors.ResolverRouter__ZeroRegistry());
    REGISTRY = registry;
  }

  function supportsInterface(bytes4 interfaceID) public pure override returns (bool) {
    return interfaceID == type(IExtendedResolver).interfaceId || super.supportsInterface(interfaceID);
  }

  function resolve(bytes calldata name, bytes calldata data) external view override returns (bytes memory) {
    bytes32 nameHash = _extractNameHash(data);
    (
      ResolutionSnapshot memory snapshot,
      ProfileDefinition memory profile,
      bytes memory userData,
      bytes memory operatorData
    ) = _loadSnapshot(nameHash, keccak256(abi.encode(name, data)));

    bytes memory result = _profileStaticcall(
      profile, abi.encodeCall(IResolutionProfile.prepareQuery, (snapshot, name, data, userData, operatorData))
    );
    (string[] memory urls, bytes memory request, bytes memory context) = abi.decode(result, (string[], bytes, bytes));
    bytes memory callData = abi.encode(snapshot, request);
    revert OffchainLookup(address(this), urls, callData, this.resolveWithProof.selector, abi.encode(snapshot, context));
  }

  function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns (bytes memory) {
    (ResolutionSnapshot memory expected, bytes memory context) = abi.decode(extraData, (ResolutionSnapshot, bytes));
    (ProfileDefinition memory profile, bytes memory userData, bytes memory operatorData) = _reloadSnapshot(expected);
    bytes memory result = _profileStaticcall(
      profile,
      abi.encodeCall(IResolutionProfile.resolveWithProof, (expected, response, context, userData, operatorData))
    );
    return abi.decode(result, (bytes));
  }

  function isSIPA(address caller) external view override returns (bool) {
    bytes memory runtime = caller.code;
    if (runtime.length < 45 || runtime.length > 24_576) return false;

    address implementation = _cloneImplementation(runtime);
    SIPAImplementation memory entry = REGISTRY.getSIPAImplementation(implementation);
    if (!entry.enabled || entry.factory == address(0)) return false;
    if (implementation.codehash != entry.implementationCodeHash) return false;
    if (!_hasCanonicalCloneRuntime(runtime, implementation)) return false;

    bytes memory args = new bytes(runtime.length - 45);
    for (uint256 i = 45; i < runtime.length; ++i) {
      args[i - 45] = runtime[i];
    }
    return
      caller == Clones.predictDeterministicAddressWithImmutableArgs(implementation, args, bytes32(0), entry.factory);
  }

  function _loadSnapshot(bytes32 nameHash, bytes32 queryHash)
    internal
    view
    returns (
      ResolutionSnapshot memory snapshot,
      ProfileDefinition memory profile,
      bytes memory userData,
      bytes memory operatorData
    )
  {
    (address owner, UserIdentity memory identity) = REGISTRY.getUserByNameHash(nameHash);
    if (owner == address(0) || identity.nameHash == bytes32(0)) revert Errors.Resolver__UserNotFound();
    profile = _enabledProfile(identity.activeProfileId);
    OpaqueRecord memory userRecord = REGISTRY.getUserProfileRecord(owner, identity.activeProfileId);
    if (userRecord.revision == 0) {
      revert Errors.ResolverRouter__UserProfileNotFound(owner, identity.activeProfileId);
    }
    address operator = _resolverOperator(profile, userRecord.data);
    OpaqueRecord memory operatorRecord = REGISTRY.getOperatorProfileRecord(operator, identity.activeProfileId);
    if (operatorRecord.revision == 0) {
      revert Errors.Resolver__ResolverOperatorNotFound(operator);
    }

    snapshot = ResolutionSnapshot({
      nameHash: nameHash,
      owner: owner,
      profileId: identity.activeProfileId,
      userRevision: userRecord.revision,
      resolverOperator: operator,
      operatorRevision: operatorRecord.revision,
      queryHash: queryHash
    });
    userData = userRecord.data;
    operatorData = operatorRecord.data;
  }

  function _reloadSnapshot(ResolutionSnapshot memory expected)
    internal
    view
    returns (ProfileDefinition memory profile, bytes memory userData, bytes memory operatorData)
  {
    (address owner, UserIdentity memory identity) = REGISTRY.getUserByNameHash(expected.nameHash);
    if (owner != expected.owner || identity.activeProfileId != expected.profileId) {
      revert Errors.ResolverRouter__StaleSnapshot();
    }
    profile = _enabledProfile(expected.profileId);
    OpaqueRecord memory userRecord = REGISTRY.getUserProfileRecord(owner, expected.profileId);
    if (userRecord.revision != expected.userRevision) revert Errors.ResolverRouter__StaleSnapshot();
    address operator = _resolverOperator(profile, userRecord.data);
    if (operator != expected.resolverOperator) revert Errors.ResolverRouter__StaleSnapshot();
    OpaqueRecord memory operatorRecord = REGISTRY.getOperatorProfileRecord(operator, expected.profileId);
    if (operatorRecord.revision != expected.operatorRevision) revert Errors.ResolverRouter__StaleSnapshot();
    userData = userRecord.data;
    operatorData = operatorRecord.data;
  }

  function _enabledProfile(bytes32 profileId) internal view returns (ProfileDefinition memory profile) {
    profile = REGISTRY.getProfile(profileId);
    if (profile.module == address(0)) revert Errors.ResolverRouter__ProfileNotFound(profileId);
    if (!profile.resolutionEnabled) revert Errors.ResolverRouter__ProfileDisabled(profileId);
    if (profile.module.codehash != profile.moduleCodeHash) {
      revert Errors.ResolverRouter__ProfileModuleCodeHashMismatch();
    }
  }

  function _resolverOperator(ProfileDefinition memory profile, bytes memory userData)
    internal
    view
    returns (address operator)
  {
    bytes memory result = _profileStaticcall(profile, abi.encodeCall(IResolutionProfile.resolverOperator, (userData)));
    if (result.length != 32) revert Errors.ResolverRouter__ProfileCallFailed();
    operator = abi.decode(result, (address));
    if (operator == address(0)) revert Errors.ResolverRouter__ProfileCallFailed();
  }

  function _profileStaticcall(ProfileDefinition memory profile, bytes memory callData)
    internal
    view
    returns (bytes memory)
  {
    if (profile.module.codehash != profile.moduleCodeHash) {
      revert Errors.ResolverRouter__ProfileModuleCodeHashMismatch();
    }
    (bool success, bytes memory result) = profile.module.staticcall{gas: profile.resolutionGasLimit}(callData);
    if (!success) _bubbleOrRevert(result);
    return result;
  }

  function _bubbleOrRevert(bytes memory result) private pure {
    if (result.length == 0) revert Errors.ResolverRouter__ProfileCallFailed();
    assembly ("memory-safe") {
      revert(add(result, 0x20), mload(result))
    }
  }

  function _extractNameHash(bytes calldata data) internal pure returns (bytes32) {
    if (data.length < 36) revert Errors.Resolver__MalformedResolveData();
    return bytes32(data[4:36]);
  }

  function _cloneImplementation(bytes memory runtime) private pure returns (address implementation) {
    uint160 value;
    for (uint256 i = 10; i < 30; ++i) {
      value = (value << 8) | uint8(runtime[i]);
    }
    return address(value);
  }

  function _hasCanonicalCloneRuntime(bytes memory runtime, address implementation) private pure returns (bool) {
    bytes memory expected =
      abi.encodePacked(hex"363d3d373d3d3d363d73", implementation, hex"5af43d82803e903d91602b57fd5bf3");
    for (uint256 i = 0; i < 45; ++i) {
      if (runtime[i] != expected[i]) return false;
    }
    return true;
  }
}
