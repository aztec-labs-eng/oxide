// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IRollup, SubmitEpochRootProofArgs} from "@aztec/core/interfaces/IRollup.sol";
import {IFirstProverCapture} from "./interfaces/IFirstProverCapture.sol";

/**
 * @title FirstProverProofSubmitter
 * @notice `submitEpochRootProof` entrypoint that captures first-prover status in the atlatl Pool
 *         atomically with the proof. Capture needs `prepareFirstProver`, the proof, and
 *         `recordFirstProver` in one transaction.
 */
contract FirstProverProofSubmitter {
  IRollup public immutable ROLLUP;
  IFirstProverCapture public immutable POOL;

  /// @notice When true, a failed first-prover capture reverts the whole transaction (proof
  ///         included). When false, capture failures are swallowed and the proof still lands.
  bool public immutable STRICT_CAPTURE;

  constructor(IRollup _rollup, IFirstProverCapture _pool, bool _strictCapture) {
    ROLLUP = _rollup;
    POOL = _pool;
    STRICT_CAPTURE = _strictCapture;
  }

  /// @dev The signature must match the Rollup's exactly so a prover node can target this contract
  ///      in place of the Rollup.
  function submitEpochRootProof(SubmitEpochRootProofArgs calldata _args) external {
    address prover = _args.args.proverId;
    uint256 checkpointNumber = _args.end;
    uint256 proofLength = _args.end - _args.start + 1;

    bool prepared = _prepareCapture(checkpointNumber, prover);
    ROLLUP.submitEpochRootProof(_args);
    if (prepared) {
      _recordCapture(checkpointNumber, proofLength, prover);
    }
  }

  function _prepareCapture(uint256 _checkpointNumber, address _prover) internal returns (bool) {
    if (STRICT_CAPTURE) {
      POOL.prepareFirstProver(_checkpointNumber, _prover);
      return true;
    }
    try POOL.prepareFirstProver(_checkpointNumber, _prover) {
      return true;
    } catch {
      return false;
    }
  }

  function _recordCapture(uint256 _checkpointNumber, uint256 _proofLength, address _prover) internal {
    if (STRICT_CAPTURE) {
      POOL.recordFirstProver(_checkpointNumber, _proofLength, _prover);
    } else {
      try POOL.recordFirstProver(_checkpointNumber, _proofLength, _prover) {} catch {}
    }
  }
}
