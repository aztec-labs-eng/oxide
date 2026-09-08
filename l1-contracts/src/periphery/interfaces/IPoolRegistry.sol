// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The name registry a Pool serves, read off it by the periphery that follows the registry's pointers.
/// TODO(benesjan): Purge this nightmare by just using INameRegistry
interface IPoolRegistry {
  function NAME_REGISTRY() external view returns (address);
}
