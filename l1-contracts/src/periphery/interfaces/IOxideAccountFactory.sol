// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The slice of `OxideAccountFactory` the `RegistrationController` calls.
interface IOxideAccountFactory {
  /// @notice Deploy the account for `bootstrap`, or return it if already deployed (idempotent).
  function deploy(address bootstrap) external returns (address account);

  /// @notice The deterministic account address for `bootstrap`, whether or not it is deployed.
  function predictAccountAddress(address bootstrap) external view returns (address);
}
