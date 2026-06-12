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
import {ITippedPortal} from "../interfaces/ITippedPortal.sol";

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

  /// @notice Per-claim prover Pool input. `claimData` is opaque to the Pool and forwarded to the
  ///         Portal's `validateProverClaimContext`; `subsidyContext` is the prover's advertised
  ///         view of the claim used to query subsidy policy and gate against the prover's
  ///         `minProverReward` before the Portal call; `path` is the Outbox membership proof for
  ///         `subsidyContext.messageLeafIndex` under `subsidyContext.epochNumber`; `proofLength`
  ///         is the (1-indexed) sub-epoch proof length the prover claims to be the shortest one
  ///         covering the message's checkpoint, anchoring the reward to the prover who proved the
  ///         smallest eligible prefix of the epoch.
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
  error EpochNotClosed(uint256 epochNumber);
  error ProofLengthExceedsEpoch(uint256 proofLength);
  error ProofLengthBelowMessageCheckpoint(uint256 proofLength, uint256 messageCheckpointPosition);
  error ProverDidNotSubmit(address prover, uint256 epochNumber, uint256 proofLength);
  error ClaimAlreadyTracked(address portal, uint256 epochNumber, uint256 leafId, address prover);

  /// @notice Run the full per-claim verification pipeline and, on success, mark the
  ///         `(portal, epoch, leafId, prover)` tuple as claimed. Returns the Portal-confirmed
  ///         reward context so the caller can compare it against the prover's advertised view.
  function verify(
    address _portalAddress,
    ITippedPortal _portal,
    address _prover,
    ProverClaim calldata _claim,
    ChainEnv memory _env,
    mapping(address => mapping(uint256 => mapping(uint256 => address))) storage _claimed
  ) internal returns (ITippedPortal.RewardContext memory portalContext) {
    uint256 pendingEpoch = Epoch.unwrap(_env.rollup.getEpochForCheckpoint(_env.rollup.getPendingCheckpointNumber()));
    require(pendingEpoch > _claim.subsidyContext.epochNumber, EpochNotClosed(_claim.subsidyContext.epochNumber));

    bytes32 messageContent;
    (messageContent, portalContext) = _portal.validateProverClaimContext(_claim.claimData);

    _verifyOutboxInclusion(_portalAddress, _portal, _claim, messageContent, _env.outbox, _env.rollupVersion);
    uint256 checkpointIndexInEpoch = _assertCheckpointBinding(_claim, _env.rollup);

    _assertProverSubmittedShortestLength(
      _claim.subsidyContext.epochNumber, checkpointIndexInEpoch + 1, _claim.proofLength, _prover, _env.rollup
    );

    uint256 leafId = (1 << _claim.path.length) + _claim.subsidyContext.messageLeafIndex;
    address existingClaimant = _claimed[_portalAddress][_claim.subsidyContext.epochNumber][leafId];
    require(
      existingClaimant == address(0),
      ClaimAlreadyTracked(_portalAddress, _claim.subsidyContext.epochNumber, leafId, existingClaimant)
    );
    _claimed[_portalAddress][_claim.subsidyContext.epochNumber][leafId] = _prover;
  }

  /// @dev Rebuild the standard `L2ToL1Msg` around the Portal-returned content and verify Outbox
  ///      inclusion. Split out so the outer prover-claim frame stays under solc's stack-depth
  ///      limit (the rebuilt envelope alone is four locals before hashing).
  function _verifyOutboxInclusion(
    address _portalAddress,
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
      recipient: DataStructures.L1Actor({actor: _portalAddress, chainId: block.chainid}),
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
    require(
      Epoch.unwrap(_rollup.getEpochForCheckpoint(firstCheckpointInEpoch)) == ctx.epochNumber,
      CheckpointEpochMismatch(ctx.checkpointNumber, ctx.epochNumber)
    );
    // Use strict `<`, not `== epoch - 1`, because empty epochs can stretch the gap by more than one.
    require(
      firstCheckpointInEpoch == 1
        || Epoch.unwrap(_rollup.getEpochForCheckpoint(firstCheckpointInEpoch - 1)) < ctx.epochNumber,
      CheckpointNotEpochBoundary(ctx.checkpointNumber, ctx.epochNumber)
    );
  }

  /// @dev Enforce that `_proofLength` is the shortest proof length covering the message's
  ///      checkpoint: it fits in the epoch (`<= MAX_CHECKPOINTS_PER_EPOCH`), it actually covers the
  ///      message (`>= _messageCheckpointPosition`, with both values 1-indexed within the epoch),
  ///      the prover submitted a proof at that length, and no shorter length in the gap
  ///      `[_messageCheckpointPosition, _proofLength - 1]` has been accepted in the epoch.
  ///
  ///      TODO: Check that `_proofLength` is the *shortest* eligible proof — no shorter
  ///      length in `[_messageCheckpointPosition, _proofLength - 1]` has an accepted proof in
  ///      the epoch. The authoritative source is the per-length outbox-root array
  ///      (`IOutbox.getRoots(epoch)` once the upstream upgrade lands): a shorter proof submitted
  ///      after a longer one is skipped at outbox-write time and leaves no root, so a non-zero
  ///      root at any shorter length means an earlier eligible proof exists. Cannot be
  ///      implemented today — the Rollup's per-length data sits behind a diamond-storage slot
  ///      that's only readable from the Rollup's own execution context.
  function _assertProverSubmittedShortestLength(
    uint256 _epoch,
    uint256 _messageCheckpointPosition,
    uint256 _proofLength,
    address _prover,
    IRollup _rollup
  ) private view {
    require(_proofLength <= Constants.MAX_CHECKPOINTS_PER_EPOCH, ProofLengthExceedsEpoch(_proofLength));
    require(
      _proofLength >= _messageCheckpointPosition,
      ProofLengthBelowMessageCheckpoint(_proofLength, _messageCheckpointPosition)
    );
    Epoch e = Epoch.wrap(_epoch);
    require(_rollup.getHasSubmitted(e, _proofLength, _prover), ProverDidNotSubmit(_prover, _epoch, _proofLength));
  }
}
