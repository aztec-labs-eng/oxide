// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {IValidatorSelection} from "@aztec/core/interfaces/IValidatorSelection.sol";
import {ChainTips} from "@aztec/core/libraries/compressed-data/Tips.sol";
import {Epoch} from "@aztec/shared/libraries/TimeMath.sol";
import {IRollupFirstProver} from "@core/interfaces/IRollupFirstProver.sol";

/**
 * @title FirstProverProofSubmitter
 * @notice Sketch-only. `submitEpochRootProof` entrypoint that guards a proof submission behind
 *         the Rollup's own `firstProvenBy` record (see `IRollupFirstProver`): a partial proof
 *         reverts if it does not land as the first proof for its checkpoint, so a losing prover
 *         submitting privately (e.g. via Flashbots Protect) never pays for a reverted tx.
 */
contract FirstProverProofSubmitter {
  IRollup public immutable ROLLUP;

  error FirstProverProofSubmitter__NotFirstProver(uint256 checkpointNumber, address prover, address firstProver);

  constructor(IRollup _rollup) {
    ROLLUP = _rollup;
  }

  /// @dev The signature must match the Rollup's exactly so a prover node can target this contract
  ///      in place of the Rollup.
  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external {
    address prover = _args.args.proverId;
    uint256 checkpointNumber = _args.end;

    // A complete-epoch proof goes after the rollup's longest-proven-length reward; the prover
    // tip is incidental, so it must never be blocked by losing the first-prover race. A partial
    // proof is only worth submitting if it lands as first, so it reverts otherwise.
    bool strict = !isProofComplete(checkpointNumber);

    ROLLUP.submitEpochRootProof(_args);

    if (strict) {
      address firstProver = IRollupFirstProver(address(ROLLUP)).firstProvenBy(checkpointNumber);
      require(firstProver == prover, FirstProverProofSubmitter__NotFirstProver(checkpointNumber, prover, firstProver));
    }
  }

  /// @dev A proof is complete when it covers every checkpoint in its epoch. In that case the
  ///      prover is after the rollup's longest-proven-length reward, not the first-prover tip,
  ///      so a lost first-prover race should not block the proof.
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
}
