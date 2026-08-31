// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {MerkleLib} from "@aztec/core/libraries/crypto/MerkleLib.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {Errors} from "./Errors.sol";

/**
 * @title ProverClaimLib
 * @notice Per-claim verification for the Portal's prover-claim flow.
 */
library ProverClaimLib {
  /// @notice Height of the balanced epoch tree whose leaves are checkpoint out-hashes.
  /// @dev Mirrors `log2(Constants.MAX_CHECKPOINTS_PER_EPOCH)`. The invariant
  ///      `1 << EPOCH_OUT_HASH_TREE_HEIGHT == Constants.MAX_CHECKPOINTS_PER_EPOCH` is asserted by
  ///      a unit test so an upstream bump fails CI rather than landing silently here.
  uint256 internal constant EPOCH_OUT_HASH_TREE_HEIGHT = 5;

  /// @notice Per-claim prover input.
  /// @param `epochNumber` The epoch of the claimed message.
  /// @param `messageLeafIndex` The message's leaf index in the Outbox epoch tree.
  /// @param `path` The Outbox membership proof for `messageLeafIndex` under `epochNumber`,
  ///         built against the epoch tree truncated to `proofLength` checkpoints (the root the
  ///         claimed proof inserted).
  /// @param `proofLength` The (partial) epoch proof length that the prover submitted,
  ///         which must cover the message's checkpoint.
  /// @param `checkpointNumber` The message's checkpoint.
  struct ProverClaim {
    uint256 epochNumber;
    uint256 messageLeafIndex;
    bytes32[] path;
    uint256 proofLength;
    uint256 checkpointNumber;
  }

  /// @notice Chain wiring the Portal assembles per call and the library reads on every claim.
  struct ChainEnv {
    IRollup rollup;
    IOutbox outbox;
    uint256 rollupVersion;
    bytes32 l2Portal;
    address portal;
  }

  /// @notice Run the full per-claim verification pipeline and, on success, mark
  ///         `(epoch, leafId)` as claimed.
  function verify(
    address _prover,
    ProverClaim calldata _claim,
    bytes32 _messageContent,
    ChainEnv memory _env,
    mapping(uint256 => mapping(uint256 => bool)) storage _claimed,
    mapping(uint256 => address) storage _firstProver
  ) internal {
    // Validate the claim's shape (checkpoint binding, proof-length bounds, prover eligibility)
    // before the outbox lookup, so malformed claims revert with their specific error rather than
    // a missing-root `UnprovenEpoch`.
    uint256 checkpointIndexInEpoch = _checkpointIndexInEpoch(_claim);
    _assertCheckpointBinding(_claim, _env.rollup, checkpointIndexInEpoch);
    uint256 messagePosition = checkpointIndexInEpoch + 1;
    _assertProverEligibleInRange(_claim, messagePosition, _prover, _env.rollup, _firstProver);
    _verifyOutboxInclusion(_claim, _messageContent, _env);
    // The unique id for the message. This won't change even when the epoch is extended.
    // Match the implementation in `Outbox.sol`.
    uint256 leafId = (1 << _claim.path.length) + _claim.messageLeafIndex;
    require(
      !_claimed[_claim.epochNumber][leafId],
      Errors.ProverClaim__ClaimAlreadyTracked(_env.portal, _claim.epochNumber, leafId)
    );
    _claimed[_claim.epochNumber][leafId] = true;
  }

  /// @dev Rebuild the standard `L2ToL1Msg` around the Portal-returned content and verify that
  ///      it is included in the Outbox. The root slot is `proofLength`: the Outbox stores one root
  ///      per exact proof prefix, and the only slot a claim can rely on is the one written by the
  ///      claimed proof itself (`getHasSubmitted` ties the prover to that length). The claim's
  ///      `path` must therefore be built against the epoch tree truncated to `proofLength`
  ///      checkpoints — a message earlier in the prefix verifies against that root like any other.
  function _verifyOutboxInclusion(ProverClaim calldata _claim, bytes32 _messageContent, ChainEnv memory _env)
    private
    view
  {
    bytes32 epochRoot = _env.outbox.getRootData(Epoch.wrap(_claim.epochNumber), _claim.proofLength);
    require(epochRoot != bytes32(0), Errors.ProverClaim__UnprovenEpoch(_claim.epochNumber));
    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: _env.l2Portal, version: _env.rollupVersion}),
      recipient: DataStructures.L1Actor({actor: _env.portal, chainId: block.chainid}),
      content: _messageContent
    });
    MerkleLib.verifyMembership(_claim.path, Hash.sha256ToField(message), _claim.messageLeafIndex, epochRoot);
  }

  /// @dev The top epoch-tree bits of an outbox leaf index select the checkpoint root slot.
  function _checkpointIndexInEpoch(ProverClaim calldata _claim) private pure returns (uint256) {
    uint256 pathLength = _claim.path.length;
    require(
      pathLength >= EPOCH_OUT_HASH_TREE_HEIGHT, Errors.ProverClaim__PathTooShort(pathLength, EPOCH_OUT_HASH_TREE_HEIGHT)
    );
    require(pathLength < 256, Errors.ProverClaim__PathTooLong(pathLength));
    require(
      _claim.messageLeafIndex < (1 << pathLength),
      Errors.ProverClaim__LeafIndexOutOfBounds(_claim.messageLeafIndex, pathLength)
    );
    return _claim.messageLeafIndex >> (pathLength - EPOCH_OUT_HASH_TREE_HEIGHT);
  }

  /// @dev Validate that the `messageLeafIndex` belongs to the claimed epoch and checkpoint.
  function _assertCheckpointBinding(ProverClaim calldata _claim, IRollup _rollup, uint256 _checkpointIndex)
    private
    view
  {
    uint256 firstCheckpointInEpoch = _claim.checkpointNumber - _checkpointIndex;
    assertFirstCheckpointInEpoch(_rollup, _claim.checkpointNumber, _claim.epochNumber, firstCheckpointInEpoch);
  }

  /// @notice Validate that `_firstCheckpointInEpoch` is the first checkpoint of `_epochNumber`:
  ///         it lives in that epoch, and (unless it is the genesis checkpoint) its predecessor
  ///         lives in a strictly earlier epoch. Reverts otherwise.
  /// @dev `_referenceCheckpointNumber` is only carried into the revert reason so callers can
  ///      report the message / capture checkpoint that drove the lookup, not the boundary
  ///      candidate itself. Validation is purely against `_firstCheckpointInEpoch`.
  function assertFirstCheckpointInEpoch(
    IRollup _rollup,
    uint256 _referenceCheckpointNumber,
    uint256 _epochNumber,
    uint256 _firstCheckpointInEpoch
  ) internal view {
    require(
      Epoch.unwrap(_rollup.getEpochForCheckpoint(_firstCheckpointInEpoch)) == _epochNumber,
      Errors.ProverClaim__CheckpointEpochMismatch(_referenceCheckpointNumber, _epochNumber)
    );
    // Use strict `<`, not `== epoch - 1`, because empty epochs can stretch the gap by more than one.
    require(
      _firstCheckpointInEpoch == Constants.INITIAL_CHECKPOINT_NUMBER
        || Epoch.unwrap(_rollup.getEpochForCheckpoint(_firstCheckpointInEpoch - 1)) < _epochNumber,
      Errors.ProverClaim__CheckpointNotEpochBoundary(_referenceCheckpointNumber, _epochNumber)
    );
  }

  /// @dev Assert `_prover` is the prover captured for the earliest checkpoint covering this claim's message.
  function _assertProverEligibleInRange(
    ProverClaim calldata _claim,
    uint256 _messagePosition,
    address _prover,
    IRollup _rollup,
    mapping(uint256 => address) storage _firstProver
  ) private view {
    // The proof length must cover the message.
    require(
      _claim.proofLength >= _messagePosition,
      Errors.ProverClaim__ProofLengthBelowMessageCheckpoint(_claim.proofLength, _messagePosition)
    );

    // The proof must be in the same epoch as the message, so the range cannot reach a later-epoch capture.
    uint256 proofCheckpointNumber = _claim.checkpointNumber + _claim.proofLength - _messagePosition;
    require(
      Epoch.unwrap(_rollup.getEpochForCheckpoint(proofCheckpointNumber)) == _claim.epochNumber,
      Errors.ProverClaim__ProofCheckpointNotInEpoch(proofCheckpointNumber, _claim.epochNumber)
    );

    // The earliest capture in [messageCheckpoint, proofCheckpoint] controls the reward and must be `_prover`:
    // a capture at checkpoint i implies a proof spanning from the epoch's first checkpoint (recordFirstProver
    // enforces it), so the earliest capture in range holds the shortest proof covering the message.
    for (uint256 i = _claim.checkpointNumber; i <= proofCheckpointNumber; i++) {
      address registered = _firstProver[i];
      if (registered != address(0)) {
        require(registered == _prover, Errors.ProverClaim__NotFirstProver(i, registered));
        // `recordFirstProver` already verified the registered prover is in the submitter set.
        return;
      }
    }

    // No capture covers the message.
    revert Errors.ProverClaim__NoFirstProverInRange(_claim.checkpointNumber, proofCheckpointNumber);
  }
}
