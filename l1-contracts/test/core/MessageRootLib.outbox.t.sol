// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {Errors} from "@core/lib/Errors.sol";
import {MessageRootLib} from "@core/lib/MessageRootLib.sol";
import {MessageRootLibBase} from "@test/core/MessageRootLibBase.t.sol";
import {OutTree} from "@test/helpers/OutTree.sol";

contract MessageRootLibOutboxTest is MessageRootLibBase {
  function test_GivenCheckpointIsAtOrBelowTheProvenTip_WhenVerifyIsCalled() external {
    bytes32[] memory belowLeaves = _leaves(1, 2);
    bytes32[] memory tipLeaves = _leaves(2, 2);
    uint256 below = _propose(belowLeaves);
    uint256 tip = _propose(tipLeaves);
    MessageRootLib.Witness memory belowLog = _logWitness(belowLeaves, 0, below, below);
    MessageRootLib.Witness memory tipLog = _logWitness(tipLeaves, 0, tip, tip);
    chain.prove(below, tip);

    vm.expectRevert(Errors.MessageRoot__UseOutbox.selector);
    lib.verify(belowLeaves[0], belowLog);
    vm.expectRevert(Errors.MessageRoot__UseOutbox.selector);
    lib.verify(tipLeaves[0], tipLog);

    lib.verify(belowLeaves[0], _outboxWitness(belowLeaves, 0, below, 2));
    lib.verify(tipLeaves[0], _outboxWitness(tipLeaves, 0, tip, 2));
  }

  function test_GivenNoProofSetTheRoot_WhenVerifyIsCalledWithAnOutboxWitness() external {
    bytes32[] memory leaves = _leaves(1, 2);
    uint256 first = _propose(leaves);
    _propose(_leaves(2, 2));
    chain.prove(first, first);
    MessageRootLib.Witness memory witness = _outboxWitness(leaves, 0, first, 2);

    vm.expectRevert(Errors.MessageRoot__UnprovenRoot.selector);
    lib.verify(leaves[0], witness);
  }

  function test_GivenProofsOfIncreasingLength_WhenEachSetsTheRootOfTheFirstCheckpoints() external {
    uint256 count = 3;
    uint256 first = rollup.getPendingCheckpointNumber() + 1;
    bytes32[][] memory leaves = new bytes32[][](count);
    for (uint256 i = 0; i < count; i++) {
      leaves[i] = _leaves(i, i + 2);
      _propose(leaves[i]);
    }
    Epoch epoch = rollup.getEpochForCheckpoint(first);

    for (uint256 proven = 1; proven <= count; proven++) {
      chain.prove(first, first + proven - 1);
      bytes32[] memory checkpointRoots = new bytes32[](proven);
      for (uint256 i = 0; i < proven; i++) {
        checkpointRoots[i] = OutTree.root(leaves[i]);
        lib.verify(leaves[i][0], _outboxWitness(leaves[i], 0, first + i, proven));
      }
      assertEq(outbox.getRootData(epoch, proven), OutTree.epochRoot(checkpointRoots));
    }
  }
}
