// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IDepositRouter {
  /// @notice Deposits into the portal on behalf of `recipientCommitment` and pays the relayer fee.
  function relayedDeposit(address token, address relayer, uint256 amount, bytes32 recipientCommitment)
    external
    returns (bytes32 key, uint256 index, uint256 creditedAmount);

  /// @notice Return the rollup version this deposit router serves.
  function rollupVersion() external view returns (uint256);
}
