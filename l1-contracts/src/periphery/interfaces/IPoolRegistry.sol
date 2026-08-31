// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The `AccountRegistry` a `DepositGateway` trusts. A registration SIPA reads it from its deposit pool to find
///         the registry to register against, so the fee approval only reaches the registry that gateway binds.
///         `DepositGateway` satisfies this through its `ACCOUNT_REGISTRY` public immutable getter.
interface IPoolRegistry {
  function ACCOUNT_REGISTRY() external view returns (address);
}
