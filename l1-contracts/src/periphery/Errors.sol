// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

library Errors {
  error ProverSubsidy__UnauthorizedPortal();

  error FirstProverProofSubmitter__CheckpointAlreadyProven(uint256 checkpoint, uint256 proven);
}
