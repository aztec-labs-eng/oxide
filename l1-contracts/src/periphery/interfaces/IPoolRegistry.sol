// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The `NameRegistry` a `Pool` trusts. A registration SIPA reads it from its own deposit pool to find the
///         controller to register against. `Pool` satisfies this through its `NAME_REGISTRY` public immutable getter.
interface IPoolRegistry {
  function NAME_REGISTRY() external view returns (address);
}
