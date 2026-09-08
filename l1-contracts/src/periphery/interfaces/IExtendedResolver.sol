// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @title IExtendedResolver
/// @notice ENSIP-10 wildcard resolution: answers a resolver call for a name the resolver does not store directly.
interface IExtendedResolver {
  /// @notice Answer the resolver call `data` for `name`.
  /// @dev An implementation may instead revert with EIP-3668 `OffchainLookup`, which tells the client to fetch the
  ///      answer from a gateway and bring it back for verification.
  /// @param name The DNS-encoded name being resolved.
  /// @param data ABI-encoded call to the resolver function being answered, such as `addr(bytes32)`.
  /// @return The ABI-encoded return value of that call.
  function resolve(bytes memory name, bytes memory data) external view returns (bytes memory);
}
