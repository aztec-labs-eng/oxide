// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IPolygonRootChain {
  function headerBlocks(uint256 _headerNumber)
    external
    view
    returns (bytes32 root, uint256 start, uint256 end, uint256 createdAt, address proposer);
}
