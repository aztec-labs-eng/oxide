// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice Builds dynamic in-memory arrays from literals. Add overloads (more elements, other element types) as
///         tests need them.
library Array {
  function from(bytes32 _a) internal pure returns (bytes32[] memory arr) {
    arr = new bytes32[](1);
    arr[0] = _a;
  }

  function from(bytes32 _a, bytes32 _b) internal pure returns (bytes32[] memory arr) {
    arr = new bytes32[](2);
    arr[0] = _a;
    arr[1] = _b;
  }
}
