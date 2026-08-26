// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IDepositPool {
  /// @notice Deposits into the portal on behalf of `recipientCommitment` and pays the relayer fee.
  function relayedDeposit(address token, address relayer, uint256 amount, bytes32 recipientCommitment)
    external
    returns (bytes32 key, uint256 index, uint256 creditedAmount);

  // A rollup version to which the deposit pool is linked.
  function rollupVersion() external view returns (uint256);
}
