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
import {Errors} from "@periphery/Errors.sol";

/**
 * @title ProverClaimLib
 * @notice Per-claim verification for the Pool's prover-claim flow.
 */
library ProverClaimLib {
  /// @notice Height of the balanced epoch tree whose leaves are checkpoint out-hashes.
  /// @dev Mirrors `log2(Constants.MAX_CHECKPOINTS_PER_EPOCH)`. The invariant
  ///      `1 << EPOCH_OUT_HASH_TREE_HEIGHT == Constants.MAX_CHECKPOINTS_PER_EPOCH` is asserted by a unit test, so an
  ///      upstream bump fails CI rather than landing silently here.
  uint256 internal constant EPOCH_OUT_HASH_TREE_HEIGHT = 5;

  /// @notice One prover claim.
  /// @param claimData Encoded input for the Portal's `consumeProverClaimContext` call.
  /// @param path Outbox membership proof for `subsidyContext.messageLeafIndex` under `subsidyContext.epochNumber`,
  ///        built against the epoch tree truncated to `proofLength` checkpoints.
  /// @param proofLength Length of the (partial) epoch proof the prover submitted; must cover the message's
  ///        checkpoint.
  /// @param checkpointNumber The message's checkpoint.
  /// @param subsidyContext The prover's advertised view of the claim, used to quote the subsidy before the Portal
  ///        call and checked against the Portal's own view afterwards.
  struct ProverClaim {
    bytes claimData;
    bytes32[] path;
    uint256 proofLength;
    uint256 checkpointNumber;
    ITippedPortal.RewardContext subsidyContext;
  }

  /// @notice Chain wiring the Pool snapshots at construction and this library reads on every claim.
  /// @param rollup The rollup checkpoints and epochs are read from.
  /// @param outbox The outbox epoch roots are read from.
  /// @param rollupVersion Version stamped into the rebuilt L2-to-L1 message.
  struct ChainEnv {
    IRollup rollup;
    IOutbox outbox;
    uint256 rollupVersion;
  }

  /// @notice Run the full per-claim verification pipeline and, on success, mark `(portal, epoch, leafId)` claimed.
  /// @param _portal Portal the message was sent to.
  /// @param _prover Address claiming the reward.
  /// @param _claim The claim to verify.
  /// @param _env Chain wiring.
  /// @param _claimed Per-`(portal, epoch, leafId)` payout flags; written here.
  /// @param _firstProver Per-checkpoint capture set; read to decide eligibility.
  /// @return portalContext The Portal's own view of the reward, for the caller to check against the advertised one.
  /// @dev Reverts if the claim is malformed, if `_prover` is not the prover captured for the earliest checkpoint
  ///      covering the message, if the message is not in the Outbox under the claimed epoch and proof length, or if
  ///      the message has already paid out.
  function verify(
    ITippedPortal _portal,
    address _prover,
    ProverClaim calldata _claim,
    ChainEnv memory _env,
    mapping(address => mapping(uint256 => mapping(uint256 => bool))) storage _claimed,
    mapping(uint256 => address) storage _firstProver
  ) internal returns (ITippedPortal.RewardContext memory portalContext) {
    (bytes32 messageContent, bytes4 operationSelector, uint256 tip, bytes memory policyData) =
      _portal.consumeProverClaimContext(_claim.claimData, _claim.subsidyContext.epochNumber, _claim.proofLength);
    portalContext = ITippedPortal.RewardContext({
      operationSelector: operationSelector,
      epochNumber: _claim.subsidyContext.epochNumber,
      messageLeafIndex: _claim.subsidyContext.messageLeafIndex,
      pathLength: _claim.path.length,
      tip: tip,
      policyData: policyData
    });

    // The claim's shape is checked before the outbox lookup, so a malformed claim reverts with its own error rather
    // than a missing-root `UnprovenEpoch`.
    uint256 checkpointIndexInEpoch = _checkpointIndexInEpoch(_claim);
    _assertCheckpointBinding(_claim, _env.rollup, checkpointIndexInEpoch);

    uint256 messagePosition = checkpointIndexInEpoch + 1;
    _assertProverEligibleInRange(_claim, messagePosition, _prover, _env.rollup, _firstProver);

    _verifyOutboxInclusion(_portal, _claim, messageContent, _env.outbox, _env.rollupVersion);

    // The message's unique id, unchanged when the epoch is later extended. Matches `Outbox.sol`.
    uint256 leafId = (1 << _claim.path.length) + _claim.subsidyContext.messageLeafIndex;
    address portalAddress = address(_portal);
    require(
      !_claimed[portalAddress][_claim.subsidyContext.epochNumber][leafId],
      Errors.ProverClaim__ClaimAlreadyTracked(portalAddress, _claim.subsidyContext.epochNumber, leafId)
    );
    _claimed[portalAddress][_claim.subsidyContext.epochNumber][leafId] = true;
  }

  /// @dev Rebuild the standard `L2ToL1Msg` around the Portal-returned content and verify it is in the Outbox.
  ///      `proofLength` selects the root: the Outbox stores one root per exact proof prefix, and the only slot a
  ///      claim may rely on is the one its own claimed proof wrote, which `getHasSubmitted` ties the prover to. The
  ///      claim's `path` must therefore be built against the epoch tree truncated to `proofLength` checkpoints.
  function _verifyOutboxInclusion(
    ITippedPortal _portal,
    ProverClaim calldata _claim,
    bytes32 _messageContent,
    IOutbox _outbox,
    uint256 _rollupVersion
  ) private view {
    bytes32 epochRoot = _outbox.getRootData(Epoch.wrap(_claim.subsidyContext.epochNumber), _claim.proofLength);
    require(epochRoot != bytes32(0), Errors.ProverClaim__UnprovenEpoch(_claim.subsidyContext.epochNumber));

    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: _portal.L2_PORTAL(), version: _rollupVersion}),
      recipient: DataStructures.L1Actor({actor: address(_portal), chainId: block.chainid}),
      content: _messageContent
    });
    MerkleLib.verifyMembership(
      _claim.path, Hash.sha256ToField(message), _claim.subsidyContext.messageLeafIndex, epochRoot
    );
  }

  /// @dev The checkpoint's index within its epoch, taken from the top epoch-tree bits of the outbox leaf index.
  ///      Reverts if the path is too short or too long for the tree, or if the leaf index does not fit the path.
  function _checkpointIndexInEpoch(ProverClaim calldata _claim) private pure returns (uint256) {
    uint256 pathLength = _claim.path.length;
    require(
      pathLength >= EPOCH_OUT_HASH_TREE_HEIGHT, Errors.ProverClaim__PathTooShort(pathLength, EPOCH_OUT_HASH_TREE_HEIGHT)
    );
    require(pathLength < 256, Errors.ProverClaim__PathTooLong(pathLength));
    require(
      _claim.subsidyContext.messageLeafIndex < (1 << pathLength),
      Errors.ProverClaim__LeafIndexOutOfBounds(_claim.subsidyContext.messageLeafIndex, pathLength)
    );
    return _claim.subsidyContext.messageLeafIndex >> (pathLength - EPOCH_OUT_HASH_TREE_HEIGHT);
  }

  /// @dev Reverts unless `messageLeafIndex` belongs to the claimed epoch and checkpoint.
  function _assertCheckpointBinding(ProverClaim calldata _claim, IRollup _rollup, uint256 _checkpointIndex)
    private
    view
  {
    ITippedPortal.RewardContext calldata ctx = _claim.subsidyContext;
    uint256 firstCheckpointInEpoch = _claim.checkpointNumber - _checkpointIndex;
    assertFirstCheckpointInEpoch(_rollup, _claim.checkpointNumber, ctx.epochNumber, firstCheckpointInEpoch);
  }

  /// @notice Reverts unless `_firstCheckpointInEpoch` is the first checkpoint of `_epochNumber`: it lives in that
  ///         epoch, and unless it is the genesis checkpoint its predecessor lives in a strictly earlier one.
  /// @param _rollup Rollup epochs are read from.
  /// @param _referenceCheckpointNumber Carried into the revert reason only, so callers can report the message or
  ///        capture checkpoint that drove the lookup rather than the boundary candidate.
  /// @param _epochNumber Epoch the boundary is claimed to open.
  /// @param _firstCheckpointInEpoch The candidate boundary checkpoint; the only value validated.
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
    // Strict `<`, not `== epoch - 1`, because empty epochs can stretch the gap by more than one.
    require(
      _firstCheckpointInEpoch == Constants.INITIAL_CHECKPOINT_NUMBER
        || Epoch.unwrap(_rollup.getEpochForCheckpoint(_firstCheckpointInEpoch - 1)) < _epochNumber,
      Errors.ProverClaim__CheckpointNotEpochBoundary(_referenceCheckpointNumber, _epochNumber)
    );
  }

  /// @dev Reverts unless `_prover` is the prover captured for the earliest checkpoint covering this claim's message.
  ///      The proof must cover the message and end in the message's own epoch, so the search cannot reach a capture
  ///      from a later epoch. A capture at checkpoint `i` implies a proof spanning from the epoch's first checkpoint,
  ///      which `Pool.recordFirstProver` enforces, so the earliest capture in range holds the shortest proof covering
  ///      the message and is the one that controls the reward.
  function _assertProverEligibleInRange(
    ProverClaim calldata _claim,
    uint256 _messagePosition,
    address _prover,
    IRollup _rollup,
    mapping(uint256 => address) storage _firstProver
  ) private view {
    require(
      _claim.proofLength >= _messagePosition,
      Errors.ProverClaim__ProofLengthBelowMessageCheckpoint(_claim.proofLength, _messagePosition)
    );

    uint256 proofCheckpointNumber = _claim.checkpointNumber + _claim.proofLength - _messagePosition;
    require(
      Epoch.unwrap(_rollup.getEpochForCheckpoint(proofCheckpointNumber)) == _claim.subsidyContext.epochNumber,
      Errors.ProverClaim__ProofCheckpointNotInEpoch(proofCheckpointNumber, _claim.subsidyContext.epochNumber)
    );

    for (uint256 i = _claim.checkpointNumber; i <= proofCheckpointNumber; i++) {
      address registered = _firstProver[i];
      if (registered != address(0)) {
        require(registered == _prover, Errors.ProverClaim__NotFirstProver(i, registered));
        // `recordFirstProver` already verified the registered prover is in the submitter set.
        return;
      }
    }

    revert Errors.ProverClaim__NoFirstProverInRange(_claim.checkpointNumber, proofCheckpointNumber);
  }
}
