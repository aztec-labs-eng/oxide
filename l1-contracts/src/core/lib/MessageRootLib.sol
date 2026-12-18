// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;
import {IEscapeHatch} from "@aztec/core/interfaces/IEscapeHatch.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IValidatorSelection} from "@aztec/core/interfaces/IValidatorSelection.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {CheckpointLog} from "@aztec/core/libraries/compressed-data/CheckpointLog.sol";
import {MerkleLib} from "@aztec/core/libraries/crypto/MerkleLib.sol";
import {Epoch, Timestamp} from "@aztec/shared/libraries/TimeMath.sol";
import {Errors} from "./Errors.sol";

library MessageRootLib {
  struct Witness {
    bool fromOutbox;
    uint256 checkpointNumber;
    uint256 epoch;
    uint256 numCheckpointsInEpoch;
    uint256 leafIndex;
    bytes32[] path;
  }

  function root(IRollup _rollup, IOutbox _outbox, Witness calldata _witness) internal view returns (bytes32) {
    if (_witness.fromOutbox) {
      bytes32 outboxRoot = _outbox.getRootData(Epoch.wrap(_witness.epoch), _witness.numCheckpointsInEpoch);
      require(outboxRoot != bytes32(0), Errors.MessageRoot__UnprovenRoot());
      return outboxRoot;
    }
    uint256 checkpointNumber = _witness.checkpointNumber;
    require(checkpointNumber > _rollup.getProvenCheckpointNumber(), Errors.MessageRoot__UseOutbox());
    require(!_rollup.canPruneAtTime(Timestamp.wrap(block.timestamp)), Errors.MessageRoot__PruneDue());
    CheckpointLog memory checkpoint = _rollup.getCheckpoint(checkpointNumber);
    Epoch epoch = _rollup.getEpochForCheckpoint(checkpointNumber);
    IEscapeHatch escapeHatch = IValidatorSelection(address(_rollup)).getEscapeHatchForEpoch(epoch);
    if (address(escapeHatch) != address(0)) {
      (bool isOpen,) = escapeHatch.isHatchOpen(epoch);
      require(!isOpen, Errors.MessageRoot__EscapeHatchUnproven());
    }
    return checkpoint.outHash;
  }

  function verify(IRollup _rollup, IOutbox _outbox, bytes32 _leaf, Witness calldata _witness) internal view {
    MerkleLib.verifyMembership(_witness.path, _leaf, _witness.leafIndex, root(_rollup, _outbox, _witness));
  }
}
