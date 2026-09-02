// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

/**
 * @title IRollupFirstProver
 * @notice Sketch-only interface. It models a PROPOSED upstream Rollup addition that does not
 *         exist yet: the Rollup recording the first prover per checkpoint itself, at proof
 *         submission. Oxide's Portal reads that record instead of capturing it independently.
 */
interface IRollupFirstProver {
  /// @notice The first prover recorded for `_checkpointNumber`, or the zero address if none.
  function firstProvenBy(uint256 _checkpointNumber) external view returns (address);
}
