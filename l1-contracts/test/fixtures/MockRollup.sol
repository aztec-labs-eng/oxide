// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IFeeJuicePortal} from "@aztec/core/interfaces/IFeeJuicePortal.sol";
import {IInbox} from "@aztec/core/interfaces/messagebridge/IInbox.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IRollupFirstProver} from "@core/interfaces/IRollupFirstProver.sol";

contract MockRollup is IRollupFirstProver {
  mapping(uint256 checkpointNumber => bytes32 archiveRoot) internal archives;
  mapping(uint256 checkpointNumber => uint256 epoch) internal epochs;
  uint256 internal provenCheckpointNumber;
  uint256 internal pendingCheckpointNumber;
  mapping(uint256 epoch => mapping(uint256 length => mapping(address prover => bool))) internal hasSubmitted;
  mapping(uint256 checkpointNumber => address prover) internal firstProver;
  IInbox internal inbox;
  IOutbox internal outbox;
  IERC20 internal feeAsset;
  IFeeJuicePortal internal feeAssetPortal;
  // Size of the real rollup's circular checkpoint-log buffer, at mainnet settings:
  // `epochDuration * (proofSubmissionEpochs + 1) + 1`.
  uint256 public constant ROUNDABOUT_SIZE = 65;

  function setArchive(uint256 _checkpointNumber, bytes32 _archiveRoot) external {
    archives[_checkpointNumber] = _archiveRoot;
  }

  function setCheckpoint(uint256 _checkpointNumber, bytes32 _archiveRoot, uint256 _epoch) external {
    archives[_checkpointNumber] = _archiveRoot;
    epochs[_checkpointNumber] = _epoch;
    // A checkpoint log exists only after the checkpoint is proposed, so the pending tip is at least this high.
    if (_checkpointNumber > pendingCheckpointNumber) {
      pendingCheckpointNumber = _checkpointNumber;
    }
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

  /// @notice Sketch of the PROPOSED upstream Rollup recording the first prover per checkpoint at
  ///         proof submission. See `IRollupFirstProver`.
  function setFirstProvenBy(uint256 _checkpointNumber, address _prover) external {
    firstProver[_checkpointNumber] = _prover;
  }

  function firstProvenBy(uint256 _checkpointNumber) external view override returns (address) {
    return firstProver[_checkpointNumber];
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

  function setFeeAsset(IERC20 _feeAsset) external {
    feeAsset = _feeAsset;
  }

  function getFeeAsset() external view returns (IERC20) {
    return feeAsset;
  }

  function setFeeAssetPortal(IFeeJuicePortal _feeAssetPortal) external {
    feeAssetPortal = _feeAssetPortal;
  }

  function getFeeAssetPortal() external view returns (IFeeJuicePortal) {
    return feeAssetPortal;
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

  /// @dev Mirrors `STFLib.getStorageTempCheckpointLog`: a checkpoint's log is readable only while
  ///      `checkpointNumber <= pending < checkpointNumber + ROUNDABOUT_SIZE`.
  function getEpochForCheckpoint(uint256 _checkpointNumber) external view returns (Epoch) {
    uint256 upperLimit = _checkpointNumber + ROUNDABOUT_SIZE;
    require(
      _checkpointNumber <= pendingCheckpointNumber && pendingCheckpointNumber < upperLimit,
      Errors.Rollup__UnavailableTempCheckpointLog(_checkpointNumber, pendingCheckpointNumber, upperLimit)
    );
    return Epoch.wrap(epochs[_checkpointNumber]);
  }
}
