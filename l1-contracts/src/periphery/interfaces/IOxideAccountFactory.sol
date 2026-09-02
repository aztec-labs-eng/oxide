// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The slice of `OxideAccountFactory` the `RegistrationController` calls. Declared as a standalone leaf
///         interface so the controller reaches the factory without importing the concrete contract, which pulls in
///         `OxideAccount` and its OpenZeppelin WebAuthn/P256 dependency — code that fails to compile under the
///         optimizer-off coverage pipeline. Keeping the controller on this interface keeps that dependency out of the
///         core coverage compile.
interface IOxideAccountFactory {
  /// @notice Deploy the account for `bootstrap`, or return it if already deployed (idempotent).
  function deploy(address bootstrap) external returns (address account);

  /// @notice The deterministic account address for `bootstrap`, whether or not it is deployed.
  function predictAccountAddress(address bootstrap) external view returns (address);
}
