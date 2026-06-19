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
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";

/**
 * @title ProverClaimLib
 * @notice Per-claim verification for the Pool's prover-claim flow.
 */
library ProverClaimLib {
  /// @notice Height of the balanced epoch tree whose leaves are checkpoint out-hashes.
  /// @dev Mirrors `log2(Constants.MAX_CHECKPOINTS_PER_EPOCH)`. The invariant
  ///      `1 << EPOCH_OUT_HASH_TREE_HEIGHT == Constants.MAX_CHECKPOINTS_PER_EPOCH` is asserted by
  ///      a unit test so an upstream bump fails CI rather than landing silently here.
  uint256 internal constant EPOCH_OUT_HASH_TREE_HEIGHT = 5;

  /// @notice Per-claim prover Pool input.
  /// @param `claimData` Encoded data for the Portal's `validateProverClaimContext` call.
  /// @param `path` The Outbox membership proof for `subsidyContext.messageLeafIndex` under
  ///         `subsidyContext.epochNumber`.
  /// @param `proofLength` The (partial) epoch proof length that the prover submitted,
  ///         which must cover the message's checkpoint.
  /// @param `subsidyContext` Prover's advertised view of the claim. Used to query subsidy policy
  ///         and gate against the prover's minimum acceptable reward before the Portal call.
  struct ProverClaim {
    bytes claimData;
    bytes32[] path;
    uint256 proofLength;
    ITippedPortal.RewardContext subsidyContext;
  }

  /// @notice Chain wiring the Pool snapshots at construction and the library reads on every claim.
  struct ChainEnv {
    IRollup rollup;
    IOutbox outbox;
    uint256 rollupVersion;
  }

  error UnprovenEpoch(uint256 epochNumber);
  error PathTooLong(uint256 pathLength);
  error LeafIndexOutOfBounds(uint256 leafIndex, uint256 pathLength);
  error CheckpointEpochMismatch(uint256 checkpointNumber, uint256 epochNumber);
  error CheckpointNotEpochBoundary(uint256 checkpointNumber, uint256 epochNumber);
  error ProofLengthBelowMessageCheckpoint(uint256 proofLength, uint256 messageCheckpointPosition);
  error ProofCheckpointNotInEpoch(uint256 proofCheckpointNumber, uint256 epochNumber);
  error ProverDidNotSubmit(address prover, uint256 epochNumber, uint256 proofLength);
  error ClaimAlreadyTracked(address portal, uint256 epochNumber, uint256 leafId);
  error NotFirstProver(uint256 checkpointNumber, address firstProver);
  error LongerCaptureExists(uint256 checkpointNumber, address registered);

  /// @notice Run the full per-claim verification pipeline and, on success, mark
  ///         `(portal, epoch, leafId)` as claimed. Returns the Portal-confirmed reward context
  ///         so the caller can compare it against the prover's advertised view.
  function verify(
    ITippedPortal _portal,
    address _prover,
    ProverClaim calldata _claim,
    ChainEnv memory _env,
    mapping(address => mapping(uint256 => mapping(uint256 => bool))) storage _claimed,
    mapping(uint256 => address) storage _firstProver
  ) internal returns (ITippedPortal.RewardContext memory portalContext) {
    bytes32 messageContent;
    (messageContent, portalContext) = _portal.validateProverClaimContext(_claim.claimData);

    _verifyOutboxInclusion(_portal, _claim, messageContent, _env.outbox, _env.rollupVersion);

    uint256 checkpointIndexInEpoch = _assertCheckpointBinding(_claim, _env.rollup);

    uint256 messagePosition = checkpointIndexInEpoch + 1;
    _assertProverEligibleInRange(_claim, messagePosition, _prover, _env.rollup, _firstProver);

    // The unique id for the message. This won't change even when the epoch is extended.
    // Match the implementation in `Outbox.sol`.
    uint256 leafId = (1 << _claim.path.length) + _claim.subsidyContext.messageLeafIndex;
    address portalAddress = address(_portal);
    require(
      !_claimed[portalAddress][_claim.subsidyContext.epochNumber][leafId],
      ClaimAlreadyTracked(portalAddress, _claim.subsidyContext.epochNumber, leafId)
    );
    _claimed[portalAddress][_claim.subsidyContext.epochNumber][leafId] = true;
  }

  /// @dev Rebuild the standard `L2ToL1Msg` around the Portal-returned content and verify that
  ///      it is included in the Outbox.
  function _verifyOutboxInclusion(
    ITippedPortal _portal,
    ProverClaim calldata _claim,
    bytes32 _messageContent,
    IOutbox _outbox,
    uint256 _rollupVersion
  ) private view {
    bytes32 epochRoot = _outbox.getRootData(Epoch.wrap(_claim.subsidyContext.epochNumber));
    require(epochRoot != bytes32(0), UnprovenEpoch(_claim.subsidyContext.epochNumber));

    require(_claim.path.length < 256, PathTooLong(_claim.path.length));
    require(
      _claim.subsidyContext.messageLeafIndex < (1 << _claim.path.length),
      LeafIndexOutOfBounds(_claim.subsidyContext.messageLeafIndex, _claim.path.length)
    );

    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: _portal.L2_PORTAL(), version: _rollupVersion}),
      recipient: DataStructures.L1Actor({actor: address(_portal), chainId: block.chainid}),
      content: _messageContent
    });
    MerkleLib.verifyMembership(
      _claim.path, Hash.sha256ToField(message), _claim.subsidyContext.messageLeafIndex, epochRoot
    );
  }

  /// @dev Validate that the `messageLeafIndex` belongs to the claimed epoch and checkpoint, and
  ///      return the index of the message's checkpoint within the epoch.
  function _assertCheckpointBinding(ProverClaim calldata _claim, IRollup _rollup)
    private
    view
    returns (uint256 checkpointIndexInEpoch)
  {
    ITippedPortal.RewardContext calldata ctx = _claim.subsidyContext;
    checkpointIndexInEpoch = ctx.messageLeafIndex >> (_claim.path.length - EPOCH_OUT_HASH_TREE_HEIGHT);
    uint256 firstCheckpointInEpoch = ctx.checkpointNumber - checkpointIndexInEpoch;
    assertFirstCheckpointInEpoch(_rollup, ctx.checkpointNumber, ctx.epochNumber, firstCheckpointInEpoch);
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
      CheckpointEpochMismatch(_referenceCheckpointNumber, _epochNumber)
    );
    // Use strict `<`, not `== epoch - 1`, because empty epochs can stretch the gap by more than one.
    require(
      _firstCheckpointInEpoch == Constants.INITIAL_CHECKPOINT_NUMBER
        || Epoch.unwrap(_rollup.getEpochForCheckpoint(_firstCheckpointInEpoch - 1)) < _epochNumber,
      CheckpointNotEpochBoundary(_referenceCheckpointNumber, _epochNumber)
    );
  }

  /// @dev Decide whether `_prover` may collect the reward for this claim.
  function _assertProverEligibleInRange(
    ProverClaim calldata _claim,
    uint256 _messagePosition,
    address _prover,
    IRollup _rollup,
    mapping(uint256 => address) storage _firstProver
  ) private view {
    // The proof length must cover the message.
    require(
      _claim.proofLength >= _messagePosition, ProofLengthBelowMessageCheckpoint(_claim.proofLength, _messagePosition)
    );

    // The proof must be in the same epoch as the message.
    uint256 proofCheckpointNumber = _claim.subsidyContext.checkpointNumber + _claim.proofLength - _messagePosition;
    require(
      Epoch.unwrap(_rollup.getEpochForCheckpoint(proofCheckpointNumber)) == _claim.subsidyContext.epochNumber,
      ProofCheckpointNotInEpoch(proofCheckpointNumber, _claim.subsidyContext.epochNumber)
    );

    // Within [messageCheckpoint, proofCheckpoint] the first capture (smallest position) wins —
    // it holds the shortest registered proof covering the message; later captures in the same
    // range are subordinate and don't need to be inspected.
    for (uint256 i = _claim.subsidyContext.checkpointNumber; i <= proofCheckpointNumber; i++) {
      address registered = _firstProver[i];
      if (registered != address(0)) {
        require(registered == _prover, NotFirstProver(i, registered));
        // `recordFirstProver` already verified the registered prover is in the submitter set.
        return;
      }
    }

    // No first-prover capture in the above range => The claimant didn't go through the first-prover capture path.
    // For the claimant to be eligible, no first-prover capture can exist in the rest of the epoch.
    uint256 maxPossibleCheckpointNumber =
      _claim.subsidyContext.checkpointNumber + Constants.MAX_CHECKPOINTS_PER_EPOCH - _messagePosition;
    for (uint256 i = proofCheckpointNumber + 1; i <= maxPossibleCheckpointNumber; i++) {
      address registered = _firstProver[i];
      if (registered != address(0)) {
        uint256 candidateEpoch = Epoch.unwrap(_rollup.getEpochForCheckpoint(i));
        require(candidateEpoch > _claim.subsidyContext.epochNumber, LongerCaptureExists(i, registered));
        // Once we see a later-epoch capture every higher checkpoint is also in a later epoch: safe to break.
        break;
      }
    }

    // No first-prover capture in this epoch covers the message — any prover who actually
    // submitted a covering proof can claim.
    Epoch epoch = Epoch.wrap(_claim.subsidyContext.epochNumber);
    require(
      _rollup.getHasSubmitted(epoch, _claim.proofLength, _prover),
      ProverDidNotSubmit(_prover, _claim.subsidyContext.epochNumber, _claim.proofLength)
    );
  }
}
