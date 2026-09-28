// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IAddressResolver {
  function addr(bytes32 node, uint256 coinType) external view returns (bytes memory);
}
