// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @dev Race-condition fixture for the Flashbots nonce-gap experiment: the first caller to run a given job ID
///      wins and every later call for that job ID reverts, mirroring the relayer's "first sweep wins" contracts.
///      Independent job IDs stay valid and can each win in the same block.
contract MockJobRace {
  error JobAlreadyRun(bytes32 jobId, address winner);

  event JobCompleted(bytes32 indexed jobId, address indexed winner, uint256 blockNumber);

  mapping(bytes32 jobId => address winner) public winnerOf;

  function runJob(bytes32 _jobId) external {
    address existingWinner = winnerOf[_jobId];
    if (existingWinner != address(0)) {
      revert JobAlreadyRun(_jobId, existingWinner);
    }
    winnerOf[_jobId] = msg.sender;
    emit JobCompleted(_jobId, msg.sender, block.number);
  }
}
