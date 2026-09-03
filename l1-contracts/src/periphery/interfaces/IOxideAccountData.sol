// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The slice of `OxideAccount`'s key-value store the `RegistrationController` writes and reads. Declared as a
///         leaf interface so the controller never imports `OxideAccount`, whose WebAuthn/P256 dependency would land in
///         its compile.
interface IOxideAccountData {
  /// @notice Stores `value` under `key`. Restricted to the account's EntryPoint or the account itself, so the
  ///         controller reaches it only through `EntryPoint.handleOps`.
  function setData(bytes32 key, bytes calldata value) external;

  function getData(bytes32 key) external view returns (bytes memory);
}
