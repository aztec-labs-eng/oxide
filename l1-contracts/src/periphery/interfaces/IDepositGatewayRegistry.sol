// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The `AccountRegistry` a deposit gateway binds. A registration SIPA reads it from its deposit gateway.
interface IDepositGatewayRegistry {
  function ACCOUNT_REGISTRY() external view returns (address);
}
