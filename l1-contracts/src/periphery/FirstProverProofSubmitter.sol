// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {IValidatorSelection} from "@aztec/core/interfaces/IValidatorSelection.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {IFirstProverCapture} from "./interfaces/IFirstProverCapture.sol";

/// @title FirstProverProofSubmitter
/// @notice Submits an epoch proof to the rollup and, in the same transaction, claims the Pool's first-prover tip
///         for whoever the proof names. A prover node points at this contract instead of the rollup to earn the
///         tip; going to the rollup directly still proves, it just claims nothing.
/// @dev Capture takes three steps in one transaction: `prepareFirstProver`, the proof, `recordFirstProver`. The
///      Pool grants the tip only when the proven tip advances to the prepared checkpoint within that transaction.
contract FirstProverProofSubmitter {
  IRollup public immutable ROLLUP;
  IFirstProverCapture public immutable POOL;

  /// @param _rollup Rollup the proof is forwarded to.
  /// @param _pool Pool that records the first prover.
  constructor(IRollup _rollup, IFirstProverCapture _pool) {
    ROLLUP = _rollup;
    POOL = _pool;
  }

  /// @notice Forwards an epoch proof to the rollup, capturing first-prover status for `_args.args.proverId`.
  /// @dev Deliberately matches the rollup's own signature so a prover node can swap the target address and change
  ///      nothing else. Permissionless; the tip goes to the prover the proof names, not to the caller.
  ///
  ///      How a capture failure is treated depends on the proof. A complete-epoch proof is paid by the rollup for
  ///      its length whatever happens here, so a failed capture is swallowed and the proof still lands. A partial
  ///      proof is worth submitting only if it takes the tip, so there a failed capture reverts everything.
  /// @param _args The rollup's own proof arguments, forwarded unchanged.
  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external {
    address prover = _args.args.proverId;
    uint256 checkpointNumber = _args.end;
    uint256 proofLength = _args.end - _args.start + 1;

    bool strict = !isProofComplete(checkpointNumber);

    bool prepared = _prepareCapture(checkpointNumber, prover, strict);
    ROLLUP.submitEpochRootProof(_args);
    if (prepared) {
      _recordCapture(checkpointNumber, proofLength, prover, strict);
    }
  }

  /// @dev Whether a proof ending at `_end` covers its epoch to the end. If a later checkpoint already exists, its
  ///      epoch answers the question. If none does, the epoch is only closed once L1 time has moved past its
  ///      boundary, since until then a proposer can still add one.
  /// @param _end Last checkpoint the proof covers.
  /// @return True when no further checkpoint can belong to that epoch.
  function isProofComplete(uint256 _end) internal view returns (bool) {
    Epoch endEpoch = ROLLUP.getEpochForCheckpoint(_end);
    ChainTips memory tips = ROLLUP.getTips();

    if (_end < tips.pending) {
      return ROLLUP.getEpochForCheckpoint(_end + 1) > endEpoch;
    }

    return IValidatorSelection(address(ROLLUP)).getCurrentEpoch() > endEpoch;
  }

  /// @dev Stages the capture flag. Reverts on failure when `_strict`, otherwise reports it so the caller can skip
  ///      the matching record.
  /// @return True if the flag was staged.
  function _prepareCapture(uint256 _checkpointNumber, address _prover, bool _strict) internal returns (bool) {
    if (_strict) {
      POOL.prepareFirstProver(_checkpointNumber, _prover);
      return true;
    }
    try POOL.prepareFirstProver(_checkpointNumber, _prover) {
      return true;
    } catch {
      return false;
    }
  }

  /// @dev Binds the prover now the proof has landed. Reverts on failure when `_strict`, otherwise gives the tip up
  ///      silently.
  function _recordCapture(uint256 _checkpointNumber, uint256 _proofLength, address _prover, bool _strict) internal {
    if (_strict) {
      POOL.recordFirstProver(_checkpointNumber, _proofLength, _prover);
    } else {
      try POOL.recordFirstProver(_checkpointNumber, _proofLength, _prover) {} catch {}
    }
  }
}
