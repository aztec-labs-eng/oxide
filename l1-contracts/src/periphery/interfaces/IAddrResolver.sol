// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IAddrResolver {
  function addr(bytes32 node) external view returns (address);
}
