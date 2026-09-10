// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IDepositPool {
  function relayedDeposit(address token, address relayer, uint256 amount, bytes32 recipientCommitment, uint256 fee)
    external
    returns (bytes32 key, uint256 index, uint256 creditedAmount);

  function rollupVersion() external view returns (uint256);
}
