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

library ProverClaimLib {
  uint256 internal constant EPOCH_OUT_HASH_TREE_HEIGHT = 5;

  struct ProverClaim {
    bytes claimData;
    bytes32[] path;
    uint256 proofLength;
    uint256 checkpointNumber;
    ITippedPortal.RewardContext subsidyContext;
  }

  struct ChainEnv {
    IRollup rollup;
    IOutbox outbox;
    uint256 rollupVersion;
  }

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

    uint256 checkpointIndexInEpoch = _checkpointIndexInEpoch(_claim);
    _assertCheckpointBinding(_claim, _env.rollup, checkpointIndexInEpoch);

    uint256 messagePosition = checkpointIndexInEpoch + 1;
    _assertProverEligibleInRange(_claim, messagePosition, _prover, _env.rollup, _firstProver);

    _verifyOutboxInclusion(_portal, _claim, messageContent, _env.outbox, _env.rollupVersion);

    uint256 leafId = (1 << _claim.path.length) + _claim.subsidyContext.messageLeafIndex;
    address portalAddress = address(_portal);
    require(
      !_claimed[portalAddress][_claim.subsidyContext.epochNumber][leafId],
      Errors.ProverClaim__ClaimAlreadyTracked(portalAddress, _claim.subsidyContext.epochNumber, leafId)
    );
    _claimed[portalAddress][_claim.subsidyContext.epochNumber][leafId] = true;
  }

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

  function _assertCheckpointBinding(ProverClaim calldata _claim, IRollup _rollup, uint256 _checkpointIndex)
    private
    view
  {
    ITippedPortal.RewardContext calldata ctx = _claim.subsidyContext;
    uint256 firstCheckpointInEpoch = _claim.checkpointNumber - _checkpointIndex;
    assertFirstCheckpointInEpoch(_rollup, _claim.checkpointNumber, ctx.epochNumber, firstCheckpointInEpoch);
  }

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
    require(
      _firstCheckpointInEpoch == Constants.INITIAL_CHECKPOINT_NUMBER
        || Epoch.unwrap(_rollup.getEpochForCheckpoint(_firstCheckpointInEpoch - 1)) < _epochNumber,
      Errors.ProverClaim__CheckpointNotEpochBoundary(_referenceCheckpointNumber, _epochNumber)
    );
  }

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
        return;
      }
    }

    revert Errors.ProverClaim__NoFirstProverInRange(_claim.checkpointNumber, proofCheckpointNumber);
  }
}
