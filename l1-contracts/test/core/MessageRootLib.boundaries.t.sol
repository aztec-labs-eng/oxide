// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {MessageRootLib} from "@core/lib/MessageRootLib.sol";
import {MessageRootLibBase} from "@test/core/MessageRootLibBase.t.sol";

contract MessageRootLibBoundariesTest is MessageRootLibBase {
  function test_GivenLeavesAtCheckpointAndEpochBoundaries_WhenVerifyIsCalled() external {
    uint256 epochDuration = rollup.getEpochDuration();
    chain.proposeProven(epochDuration - 1);
    bytes32[] memory firstLeaves = _leaves(1, 3);
    bytes32[] memory lastLeaves = _leaves(2, 3);
    uint256 first = _propose(firstLeaves);
    for (uint256 i = 0; i < epochDuration - 2; i++) {
      chain.propose(bytes32(0));
    }
    uint256 last = _propose(lastLeaves);
    assertEq(last - first + 1, epochDuration);
    assertEq(Epoch.unwrap(rollup.getEpochForCheckpoint(last)), Epoch.unwrap(rollup.getEpochForCheckpoint(first)));

    MessageRootLib.Witness memory highest = _logWitness(lastLeaves, 2, last, last);
    assertEq(_logWitness(firstLeaves, 0, first, last).leafIndex, 0);
    assertEq(highest.leafIndex, (1 << highest.path.length) - 1);
    for (uint256 leaf = 0; leaf < 3; leaf += 2) {
      lib.verify(firstLeaves[leaf], _logWitness(firstLeaves, leaf, first, last));
      lib.verify(lastLeaves[leaf], _logWitness(lastLeaves, leaf, last, last));
    }

    chain.prove(first, last);
    for (uint256 leaf = 0; leaf < 3; leaf += 2) {
      lib.verify(firstLeaves[leaf], _outboxWitness(firstLeaves, leaf, first, epochDuration));
      lib.verify(lastLeaves[leaf], _outboxWitness(lastLeaves, leaf, last, epochDuration));
    }
  }
}
