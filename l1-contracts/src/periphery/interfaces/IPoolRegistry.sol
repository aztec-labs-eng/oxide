// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The `AccountRegistry` a `Pool` trusts. A registration SIPA reads it from its own deposit pool to find the
///         registry to register against, so the fee approval only ever reaches the registry that pool binds. `Pool`
///         satisfies this through its `ACCOUNT_REGISTRY` public immutable getter.
interface IPoolRegistry {
  function ACCOUNT_REGISTRY() external view returns (address);
}
