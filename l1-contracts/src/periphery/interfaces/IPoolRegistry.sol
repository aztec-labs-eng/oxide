// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @title IPoolRegistry
/// @notice The name registry a Pool serves, read off the Pool by periphery that follows the registry's pointers.
/// @dev TODO: drop this and read the Pool through `INameRegistry` instead.
interface IPoolRegistry {
  /// @notice The name registry this Pool serves.
  function NAME_REGISTRY() external view returns (address);
}
