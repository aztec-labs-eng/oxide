// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice Exposes the `AccountRegistry` trusted by a `DepositRouter`.
interface IDepositRouterRegistry {
  function ACCOUNT_REGISTRY() external view returns (address);
}
