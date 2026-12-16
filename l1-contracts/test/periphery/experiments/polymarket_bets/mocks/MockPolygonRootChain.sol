// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IPolygonRootChain} from "@periphery/experiments/polymarket_bets/interfaces/IPolygonRootChain.sol";

contract MockPolygonRootChain is IPolygonRootChain {
  struct HeaderBlock {
    bytes32 root;
    uint256 start;
    uint256 end;
    uint256 createdAt;
    address proposer;
  }

  mapping(uint256 headerNumber => HeaderBlock header) internal headers;

  function setHeaderBlock(uint256 _headerNumber, bytes32 _root, uint256 _start, uint256 _end, uint256 _createdAt)
    external
  {
    headers[_headerNumber] =
      HeaderBlock({root: _root, start: _start, end: _end, createdAt: _createdAt, proposer: address(0)});
  }

  function headerBlocks(uint256 _headerNumber)
    external
    view
    returns (bytes32 root, uint256 start, uint256 end, uint256 createdAt, address proposer)
  {
    HeaderBlock memory header = headers[_headerNumber];
    return (header.root, header.start, header.end, header.createdAt, header.proposer);
  }
}
