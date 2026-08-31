// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {IValidatorSelection} from "@aztec/core/interfaces/IValidatorSelection.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {IOxidePortal} from "@core/interfaces/IOxidePortal.sol";

/**
 * @title FirstProverProofSubmitter
 * @notice `submitEpochRootProof` entrypoint that captures first-prover status in the Portal
 *         atomically with the proof. Capture needs `prepareFirstProver`, the proof, and
 *         `recordFirstProver` in one transaction.
 */
contract FirstProverProofSubmitter {
  IRollup public immutable ROLLUP;
  IOxidePortal public immutable PORTAL;

  constructor(IRollup _rollup, IOxidePortal _portal) {
    require(address(_portal.ROLLUP()) == address(_rollup));
    ROLLUP = _rollup;
    PORTAL = _portal;
  }

  /// @dev The signature must match the Rollup's exactly so a prover node can target this contract
  ///      in place of the Rollup.
  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external {
    address prover = _args.args.proverId;
    uint256 checkpointNumber = _args.end;
    uint256 proofLength = _args.end - _args.start + 1;

    // A complete-epoch proof goes after the rollup's longest-proven-length reward; the prover
    // tip is incidental, so capture failures are swallowed and the proof still lands. A partial
    // proof is only worth submitting if it captures the first-prover tip, so capture failures
    // revert the whole transaction.
    bool strict = !isProofComplete(checkpointNumber);

    bool prepared = _prepareCapture(checkpointNumber, prover, strict);
    ROLLUP.submitEpochRootProof(_args);
    if (prepared) {
      _recordCapture(checkpointNumber, proofLength, prover, strict);
    }
  }

  /// @dev A proof is complete when it covers every checkpoint in its epoch. In that case the
  ///      prover is after the rollup's longest-proven-length reward, not the first-prover tip,
  ///      so we should not let a capture failure block the proof.
  function isProofComplete(uint256 _end) internal view returns (bool) {
    Epoch endEpoch = ROLLUP.getEpochForCheckpoint(_end);
    ChainTips memory tips = ROLLUP.getTips();

    // A later checkpoint already exists: peek at its epoch.
    // Same epoch -> more checkpoints in endEpoch that this proof omits -> partial.
    // Later epoch -> _end was the last checkpoint of endEpoch -> complete.
    if (_end < tips.pending) {
      return ROLLUP.getEpochForCheckpoint(_end + 1) > endEpoch;
    }

    // No later checkpoint exists yet. Complete only once L1 time has passed the epoch boundary;
    // otherwise a proposer can still land another checkpoint in endEpoch.
    return IValidatorSelection(address(ROLLUP)).getCurrentEpoch() > endEpoch;
  }

  function _prepareCapture(uint256 _checkpointNumber, address _prover, bool _strict) internal returns (bool) {
    if (_strict) {
      PORTAL.prepareFirstProver(_checkpointNumber, _prover);
      return true;
    }
    try PORTAL.prepareFirstProver(_checkpointNumber, _prover) {
      return true;
    } catch {
      return false;
    }
  }

  function _recordCapture(uint256 _checkpointNumber, uint256 _proofLength, address _prover, bool _strict) internal {
    if (_strict) {
      PORTAL.recordFirstProver(_checkpointNumber, _proofLength, _prover);
    } else {
      try PORTAL.recordFirstProver(_checkpointNumber, _proofLength, _prover) {} catch {}
    }
  }
}
