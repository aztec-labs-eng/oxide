// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @title IFirstProverCapture
/// @notice Records who was first to prove a checkpoint. Called on either side of a Rollup proof submission, within
///         one transaction.
interface IFirstProverCapture {
  /// @notice Stage `prover` as the address about to prove `checkpointNumber`.
  /// @dev The flag is transient, so it is only visible to a `recordFirstProver` in the same transaction. Reverts if
  ///      `checkpointNumber` is already proven.
  /// @param checkpointNumber Checkpoint the proof will advance the proven tip to.
  /// @param prover Address to stage.
  function prepareFirstProver(uint256 checkpointNumber, address prover) external;

  /// @notice Bind `prover` as first to prove `checkpointNumber`, once the proven tip has advanced to it.
  /// @dev Permissionless: the staged flag and the tip having just advanced are together what attest that `prover`
  ///      drove the proof in. One prover per checkpoint; a second call reverts.
  /// @param checkpointNumber Checkpoint that has just been proven.
  /// @param proofLength Position of `checkpointNumber` within its epoch.
  /// @param prover Address being bound.
  function recordFirstProver(uint256 checkpointNumber, uint256 proofLength, address prover) external;
}
