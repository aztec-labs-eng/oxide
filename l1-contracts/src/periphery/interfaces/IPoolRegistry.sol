// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The `AccountRegistry` a deposit route binds. A registration SIPA reads it from its deposit pool.
interface IPoolRegistry {
  function ACCOUNT_REGISTRY() external view returns (address);
}
