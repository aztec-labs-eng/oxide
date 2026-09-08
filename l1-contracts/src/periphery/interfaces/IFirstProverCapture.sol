// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IFirstProverCapture {
  function prepareFirstProver(uint256 checkpointNumber, address prover) external;
  function recordFirstProver(uint256 checkpointNumber, uint256 proofLength, address prover) external;
}
