// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice Minimal first-prover capture surface.
/// @dev `IOxidePortal` exposes this surface in the production deployment.
interface IFirstProverCapture {
  function prepareFirstProver(uint256 _checkpointNumber, address _prover) external;

  function recordFirstProver(uint256 _checkpointNumber, uint256 _proofLength, address _prover) external;
}
