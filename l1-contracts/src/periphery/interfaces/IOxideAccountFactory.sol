// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @title IOxideAccountFactory
/// @notice The part of `OxideAccountFactory` the `RegistrationController` calls.
interface IOxideAccountFactory {
  /// @notice Deploy the account owned by `bootstrap`, or return it if it already exists.
  /// @dev Idempotent, as ERC-4337 bundler simulation requires: an existing account is returned rather than reverted
  ///      on.
  /// @param bootstrap Bootstrap key the account is derived from.
  /// @return account The account address.
  function deploy(address bootstrap) external returns (address account);

  /// @notice The address the account for `bootstrap` has, whether or not it is deployed.
  /// @param bootstrap Bootstrap key the account is derived from.
  /// @return The account address.
  function predictAccountAddress(address bootstrap) external view returns (address);
}
