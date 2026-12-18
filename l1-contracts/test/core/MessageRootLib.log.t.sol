// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {Epoch, Timestamp} from "@aztec/shared/libraries/TimeMath.sol";
import {Errors} from "@core/lib/Errors.sol";
import {MessageRootLib} from "@core/lib/MessageRootLib.sol";
import {MessageRootLibBase} from "@test/core/MessageRootLibBase.t.sol";

contract MessageRootLibLogTest is MessageRootLibBase {
  function test_GivenLeafInUnprovenCheckpoint_WhenVerifyIsCalledTwice() external {
    bytes32[] memory leaves = _leaves(1, 3);
    uint256 checkpointNumber = _propose(leaves);
    MessageRootLib.Witness memory witness = _logWitness(leaves, 1, checkpointNumber, checkpointNumber);

    assertEq(rollup.getProvenCheckpointNumber(), 0);
    assertEq(lib.root(witness), rollup.getCheckpoint(checkpointNumber).outHash);
    lib.verify(leaves[1], witness);
    lib.verify(leaves[1], witness);
  }

  function test_GivenLeafInEarlierCheckpointOfTheEpoch_WhenVerifiedAgainstEachLaterCheckpoint() external {
    bytes32[] memory leaves = _leaves(1, 3);
    uint256 first = _propose(leaves);
    _propose(_leaves(2, 2));
    uint256 last = _propose(_leaves(3, 1));
    assertEq(Epoch.unwrap(rollup.getEpochForCheckpoint(last)), Epoch.unwrap(rollup.getEpochForCheckpoint(first)));

    for (uint256 through = first; through <= last; through++) {
      lib.verify(leaves[2], _logWitness(leaves, 2, first, through));
    }
  }

  function test_GivenEscapeHatchIsOpenForTheEpoch_WhenVerifyIsCalled() external {
    chain.openEscapeHatch();
    bytes32[] memory leaves = _leaves(1, 2);
    uint256 checkpointNumber = _propose(leaves);
    MessageRootLib.Witness memory logWitness = _logWitness(leaves, 0, checkpointNumber, checkpointNumber);

    vm.expectRevert(Errors.MessageRoot__EscapeHatchUnproven.selector);
    lib.verify(leaves[0], logWitness);

    chain.prove(checkpointNumber, checkpointNumber);
    lib.verify(leaves[0], _outboxWitness(leaves, 0, checkpointNumber, 1));
  }

  function test_GivenEscapeHatchIsClosedForTheEpoch_WhenVerifyIsCalled() external {
    chain.openEscapeHatch();
    Epoch closed = rollup.getCurrentEpoch() + Epoch.wrap(chain.escapeHatch().getActiveDuration());
    vm.warp(Timestamp.unwrap(rollup.getTimestampForEpoch(closed)));
    assertEq(address(rollup.getEscapeHatchForEpoch(closed)), address(chain.escapeHatch()));
    bytes32[] memory leaves = _leaves(1, 2);
    uint256 checkpointNumber = _propose(leaves);

    lib.verify(leaves[0], _logWitness(leaves, 0, checkpointNumber, checkpointNumber));
  }

  function test_GivenPruneIsDue_WhenVerifyIsCalled() external {
    bytes32[] memory provenLeaves = _leaves(1, 2);
    bytes32[] memory lateLeaves = _leaves(2, 2);
    uint256 proven = _propose(provenLeaves);
    uint256 late = _propose(lateLeaves);
    chain.prove(proven, proven);
    MessageRootLib.Witness memory logWitness = _logWitness(lateLeaves, 0, late, late);
    MessageRootLib.Witness memory outboxWitness = _outboxWitness(provenLeaves, 0, proven, 1);

    chain.warpToPruneDue();
    assertTrue(rollup.canPruneAtTime(Timestamp.wrap(vm.getBlockTimestamp())));

    vm.expectRevert(Errors.MessageRoot__PruneDue.selector);
    lib.verify(lateLeaves[0], logWitness);
    lib.verify(provenLeaves[0], outboxWitness);
  }
}
