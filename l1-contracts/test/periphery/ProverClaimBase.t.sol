// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {Pool} from "@periphery/Pool.sol";
import {ProverClaimLib} from "@periphery/ProverClaimLib.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";
import {OxidePortal} from "@core/OxidePortal.sol";

import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";
import {Constants} from "@aztec/core/libraries/ConstantsGen.sol";
import {DataStructures} from "@aztec/core/libraries/DataStructures.sol";
import {Errors} from "@aztec/core/libraries/Errors.sol";
import {Hash} from "@aztec/core/libraries/crypto/Hash.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";

import {OxidePortalBase} from "@test/core/OxidePortalBase.t.sol";
import {Errors as CoreErrors} from "@core/lib/Errors.sol";
import {Errors as PeripheryErrors} from "@periphery/Errors.sol";

/// @notice Staging for `Pool.processProverClaims` tests. `_seedClaim` seeds the mock outbox with a leaf that
///         hashes to the portal's expected L2->L1 message, wires the mock rollup to bind the claimed
///         `(epoch, checkpointNumber)` to the position the leaf index encodes, and marks the prover as having
///         submitted a proof in the closed epoch, so the claim it returns passes through the Pool.
abstract contract ProverClaimBase is OxidePortalBase {
  address internal constant PROVER = address(0xBEEF);
  address internal constant L1_RECIPIENT = address(0xA1);

  uint256 internal constant CLAIM_EPOCH = 9;

  /// @dev `PATH_LENGTH = 7` reserves the top `EPOCH_OUT_HASH_TREE_HEIGHT = 5` bits for the epoch
  ///      tree and leaves 2 for the per-checkpoint subtree. `LEAF_INDEX = 10` (= 0b0001010) puts
  ///      the checkpoint at index 2 within the epoch (1-indexed position 3).
  uint256 internal constant PATH_LENGTH = 7;
  uint256 internal constant LEAF_INDEX = 10;
  uint256 internal constant CHECKPOINT_INDEX_IN_EPOCH = 2;
  uint256 internal constant CHECKPOINT_NUMBER = 11;
  uint256 internal constant FIRST_CHECKPOINT_IN_EPOCH = CHECKPOINT_NUMBER - CHECKPOINT_INDEX_IN_EPOCH;
  /// @dev Smallest length that covers the message's checkpoint (1-indexed position 3).
  uint256 internal constant PROOF_LENGTH = CHECKPOINT_INDEX_IN_EPOCH + 1;

  /// @dev Reconstruct the same L2->L1 message the portal's `buildProverClaimContext` would
  ///      compute for the given content, so the outbox seeding lines up.
  function _expectedMessageHash(IOxidePortal.WithdrawContent memory _content) internal view returns (bytes32) {
    bytes32 contentHash = Hash.sha256ToField(
      abi.encodeWithSignature(
        "tippedWithdraw(address,uint256,uint256,uint256,uint256)",
        _content.recipient,
        _content.amount,
        _content.processorTip,
        _content.proverTip,
        _content.randomness
      )
    );
    DataStructures.L2ToL1Msg memory message = DataStructures.L2ToL1Msg({
      sender: DataStructures.L2Actor({actor: L2_PORTAL, version: ROLLUP_VERSION}),
      recipient: DataStructures.L1Actor({actor: address(portal), chainId: block.chainid}),
      content: contentHash
    });
    return Hash.sha256ToField(message);
  }

  function _buildPath(bytes32 _leaf, uint256 _leafIndex, uint256 _depth)
    internal
    pure
    returns (bytes32 root, bytes32[] memory path)
  {
    path = new bytes32[](_depth);
    bytes32 acc = _leaf;
    for (uint256 h = 0; h < _depth; h++) {
      path[h] = bytes32(uint256(0xA0) + h);
      bool isRight = ((_leafIndex >> h) & 1) == 1;
      acc = isRight ? Hash.sha256ToField(bytes.concat(path[h], acc)) : Hash.sha256ToField(bytes.concat(acc, path[h]));
    }
    root = acc;
  }

  function _wireRollupBoundary() internal {
    // `firstCheckpointInEpoch` in CLAIM_EPOCH; predecessor in an earlier epoch.
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH, bytes32(0), CLAIM_EPOCH);
    rollup.setCheckpoint(FIRST_CHECKPOINT_IN_EPOCH - 1, bytes32(0), CLAIM_EPOCH - 1);
    rollup.setCheckpoint(CHECKPOINT_NUMBER, DEFAULT_ARCHIVE_ROOT, CLAIM_EPOCH);
  }

  function _buildClaim(IOxidePortal.WithdrawContent memory _content, bytes memory _teeSignature)
    internal
    returns (ProverClaimLib.ProverClaim memory claim, bytes32 messageHash)
  {
    messageHash = _expectedMessageHash(_content);
    (bytes32 root, bytes32[] memory path) = _buildPath(messageHash, LEAF_INDEX, PATH_LENGTH);
    outbox.setRoot(CLAIM_EPOCH, PROOF_LENGTH, root);

    bytes memory claimData = abi.encodePacked(
      IOxidePortal.withdraw.selector,
      abi.encode(
        IOxidePortal.ProverClaimArgs({
          content: _content,
          checkpointNumber: CHECKPOINT_NUMBER,
          withdrawalId: WITHDRAWAL_ID,
          teeSignature: _teeSignature
        })
      )
    );

    claim = ProverClaimLib.ProverClaim({
      claimData: claimData,
      path: path,
      proofLength: PROOF_LENGTH,
      checkpointNumber: CHECKPOINT_NUMBER,
      subsidyContext: ITippedPortal.RewardContext({
        operationSelector: IOxidePortal.withdraw.selector,
        epochNumber: CLAIM_EPOCH,
        messageLeafIndex: LEAF_INDEX,
        pathLength: path.length,
        tip: _content.proverTip,
        policyData: abi.encode(
          IOxidePortal.OxidePortalProverClaimPolicyData({
            recipient: _content.recipient, recipientAmount: _content.amount - _content.processorTip - _content.proverTip
          })
        )
      })
    });
  }

  /// @dev Capture PROVER for the message's checkpoint so claims for it are eligible.
  function _captureFirstProver() internal {
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER - 1);
    pool.prepareFirstProver(CHECKPOINT_NUMBER, PROVER);
    rollup.setProvenCheckpointNumber(CHECKPOINT_NUMBER);
    pool.recordFirstProver(CHECKPOINT_NUMBER, PROOF_LENGTH, PROVER);
  }

  function _seedClaim(uint256 _proverTip, uint256 _randomness)
    internal
    returns (ProverClaimLib.ProverClaim memory claim, IOxidePortal.WithdrawContent memory content)
  {
    _wireRollupBoundary();
    rollup.setHasSubmitted(CLAIM_EPOCH, PROOF_LENGTH, PROVER, true);
    _captureFirstProver();

    content = IOxidePortal.WithdrawContent({
      recipient: L1_RECIPIENT, amount: 100 ether, processorTip: 0, proverTip: _proverTip, randomness: _randomness
    });
    bytes memory sig = _signTee(teePk, _teeDigest(content));
    (claim,) = _buildClaim(content, sig);
  }

  function _teeDigest(IOxidePortal.WithdrawContent memory _content) internal view returns (bytes32) {
    bytes32 messageHash = _expectedMessageHash(_content);
    return _teeWithdrawalFinalDigest(DEFAULT_ARCHIVE_ROOT, WITHDRAWAL_ID, messageHash);
  }

  bytes32 internal constant WITHDRAWAL_ID = bytes32(uint256(0xC1A1));
}
