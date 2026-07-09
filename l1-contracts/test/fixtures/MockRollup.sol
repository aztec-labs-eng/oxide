// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {CheckpointLog} from "@aztec/core/interfaces/IRollup.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {FeeHeader} from "@aztec/core/libraries/compressed-data/fees/FeeStructs.sol";
import {Epoch, Slot} from "@aztec/shared/libraries/TimeMath.sol";

contract MockRollup {
  mapping(uint256 checkpointNumber => bytes32 archiveRoot) internal archives;
  mapping(uint256 checkpointNumber => bytes32 outHash) internal outHashes;
  mapping(uint256 checkpointNumber => uint256 epoch) internal epochs;
  uint256 internal provenCheckpointNumber;
  uint256 internal pendingCheckpointNumber;
  mapping(uint256 epoch => mapping(uint256 length => mapping(address prover => bool))) internal hasSubmitted;
  IInbox internal inbox;
  IOutbox internal outbox;

  function setArchive(uint256 _checkpointNumber, bytes32 _archiveRoot) external {
    archives[_checkpointNumber] = _archiveRoot;
  }

  function setCheckpoint(uint256 _checkpointNumber, bytes32 _archiveRoot, uint256 _epoch, bytes32 _outHash) external {
    archives[_checkpointNumber] = _archiveRoot;
    epochs[_checkpointNumber] = _epoch;
    outHashes[_checkpointNumber] = _outHash;
  }

  function setProvenCheckpointNumber(uint256 _checkpointNumber) external {
    provenCheckpointNumber = _checkpointNumber;
  }

  function getProvenCheckpointNumber() external view returns (uint256) {
    return provenCheckpointNumber;
  }

  function setPendingCheckpointNumber(uint256 _checkpointNumber) external {
    pendingCheckpointNumber = _checkpointNumber;
  }

  function getPendingCheckpointNumber() external view returns (uint256) {
    return pendingCheckpointNumber;
  }

  function setHasSubmitted(uint256 _epoch, uint256 _length, address _prover, bool _submitted) external {
    hasSubmitted[_epoch][_length][_prover] = _submitted;
  }

  function getHasSubmitted(Epoch _epoch, uint256 _length, address _prover) external view returns (bool) {
    return hasSubmitted[Epoch.unwrap(_epoch)][_length][_prover];
  }

  function setInbox(IInbox _inbox) external {
    inbox = _inbox;
  }

  function getInbox() external view returns (IInbox) {
    return inbox;
  }

  function setOutbox(IOutbox _outbox) external {
    outbox = _outbox;
  }

  function getOutbox() external view returns (IOutbox) {
    return outbox;
  }

  function getVersion() external pure returns (uint256) {
    return 7;
  }

  // The real Inbox refuses messages until the rollup reports a nonzero mana target.
  function getManaTarget() external pure returns (uint256) {
    return 1;
  }

  function archiveAt(uint256 _checkpointNumber) external view returns (bytes32) {
    return archives[_checkpointNumber];
  }

  function getEpochForCheckpoint(uint256 _checkpointNumber) external view returns (Epoch) {
    return Epoch.wrap(epochs[_checkpointNumber]);
  }

  function getCheckpoint(uint256 _checkpointNumber) external view returns (CheckpointLog memory) {
    return CheckpointLog({
      archive: archives[_checkpointNumber],
      headerHash: bytes32(0),
      blobCommitmentsHash: bytes32(0),
      outHash: outHashes[_checkpointNumber],
      attestationsHash: bytes32(0),
      payloadDigest: bytes32(0),
      slotNumber: Slot.wrap(0),
      feeHeader: FeeHeader({excessMana: 0, manaUsed: 0, ethPerFeeAsset: 0, congestionCost: 0, proverCost: 0})
    });
  }
}
