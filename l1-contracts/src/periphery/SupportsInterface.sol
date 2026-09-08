// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {ISupportsInterface} from "./interfaces/ISupportsInterface.sol";

/// @title SupportsInterface
/// @notice ERC-165 base that recognises `ISupportsInterface` alone. Contracts inherit it and override
///         `supportsInterface` to add their own interfaces on top.
abstract contract SupportsInterface is ISupportsInterface {
  /// @notice Whether this contract implements the interface identified by `interfaceID`.
  /// @param interfaceID ERC-165 interface identifier.
  /// @return True for `ISupportsInterface`, false for anything else.
  function supportsInterface(bytes4 interfaceID) public pure virtual override returns (bool) {
    return interfaceID == type(ISupportsInterface).interfaceId;
  }
}
