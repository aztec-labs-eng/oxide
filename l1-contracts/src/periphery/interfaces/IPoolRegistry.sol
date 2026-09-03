// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// TODO(benesjan): Purge this nightmare by just using INameRegistry 
interface IPoolRegistry {
  function NAME_REGISTRY() external view returns (address);
}
