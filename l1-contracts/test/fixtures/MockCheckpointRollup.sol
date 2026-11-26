// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {CheckpointLog} from "@aztec/core/libraries/compressed-data/CheckpointLog.sol";
import {Slot, Timestamp} from "@aztec/shared/libraries/TimeMath.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";

contract MockCheckpointRollup {
  IERC20 internal feeAsset;
  uint256 internal latestCheckpoint;
  uint256 internal price;
  uint256 internal proposedAt;

  constructor(IERC20 _feeAsset) {
    feeAsset = _feeAsset;
  }

  function getFeeAsset() external view returns (IERC20) {
    return feeAsset;
  }

  function getPendingCheckpointNumber() external view returns (uint256) {
    return latestCheckpoint;
  }

  function getCheckpoint(uint256 _checkpointNumber) external view returns (CheckpointLog memory log) {
    require(_checkpointNumber == latestCheckpoint, "MockCheckpointRollup: not the latestCheckpoint");
    log.slotNumber = Slot.wrap(_checkpointNumber);
    log.feeHeader.ethPerFeeAsset = price;
  }

  function getTimestampForSlot(Slot _slot) external view returns (Timestamp) {
    require(Slot.unwrap(_slot) == latestCheckpoint, "MockCheckpointRollup: not the latestCheckpoint slot");
    return Timestamp.wrap(proposedAt);
  }

  function setLatestCheckpoint(uint256 _latestCheckpoint, uint256 _price, uint256 _proposedAt) external {
    latestCheckpoint = _latestCheckpoint;
    price = _price;
    proposedAt = _proposedAt;
  }
}
