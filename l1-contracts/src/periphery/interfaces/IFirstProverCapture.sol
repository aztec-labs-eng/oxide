// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice The Pool's first-prover capture surface, called around a Rollup proof submission within
///         a single transaction.
interface IFirstProverCapture {
  // Stages a transient flag before the proof.
  function prepareFirstProver(uint256 checkpointNumber, address prover) external;
  // Binds the prover after the proven tip advances to `checkpointNumber`.
  function recordFirstProver(uint256 checkpointNumber, uint256 proofLength, address prover) external;
}
