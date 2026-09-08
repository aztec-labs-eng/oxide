// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @title ISupportsInterface
/// @notice ERC-165 interface detection.
interface ISupportsInterface {
  /// @notice Whether this contract implements `interfaceID`.
  /// @param interfaceID ERC-165 interface identifier.
  /// @return True if implemented.
  function supportsInterface(bytes4 interfaceID) external pure returns (bool);
}
