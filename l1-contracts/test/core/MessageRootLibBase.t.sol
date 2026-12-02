// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Test} from "forge-std/Test.sol";
import {Rollup} from "@aztec/core/Rollup.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {MessageRootLib} from "@core/lib/MessageRootLib.sol";
import {OutTree} from "@test/helpers/OutTree.sol";
import {RollupHarness} from "@test/helpers/RollupHarness.sol";
import {MessageRootHarness} from "@test/mocks/MessageRootHarness.sol";

abstract contract MessageRootLibBase is Test {
  RollupHarness internal chain;
  Rollup internal rollup;
  IOutbox internal outbox;
  MessageRootHarness internal lib;

  function setUp() public virtual {
    chain = new RollupHarness();
    rollup = chain.rollup();
    outbox = chain.outbox();
    lib = new MessageRootHarness(IRollup(address(rollup)), outbox);
  }

  function _propose(bytes32[] memory _checkpointLeaves) internal returns (uint256) {
    return chain.propose(OutTree.root(_checkpointLeaves));
  }

  function _logWitness(bytes32[] memory _checkpointLeaves, uint256 _leaf, uint256 _checkpointNumber, uint256 _through)
    internal
    view
    returns (MessageRootLib.Witness memory)
  {
    (bytes32[] memory path, uint256 index) = OutTree.path(_checkpointLeaves, _leaf);
    return chain.logWitness(_checkpointNumber, _through, path, index);
  }

  function _outboxWitness(
    bytes32[] memory _checkpointLeaves,
    uint256 _leaf,
    uint256 _checkpointNumber,
    uint256 _numCheckpointsInEpoch
  ) internal view returns (MessageRootLib.Witness memory) {
    (bytes32[] memory path, uint256 index) = OutTree.path(_checkpointLeaves, _leaf);
    return chain.outboxWitness(_checkpointNumber, _numCheckpointsInEpoch, path, index);
  }

  function _leaves(uint256 _seed, uint256 _count) internal pure returns (bytes32[] memory leaves) {
    leaves = new bytes32[](_count);
    for (uint256 i = 0; i < _count; i++) {
      leaves[i] = bytes32(uint256(keccak256(abi.encode(_seed, i))) >> 8);
    }
  }
}
