// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IDepositPool {
  // Deposits `amount` of `token` into the portal on behalf of `recipientCommitment` and pays `fee` of it to
  // `relayer`. The caller supplies the fee out of the amount it is depositing; a blessed SIPA passes the immutable
  // its implementation pins, which is the same figure the subsidy manager quotes against.
  function relayedDeposit(address token, address relayer, uint256 amount, bytes32 recipientCommitment, uint256 fee)
    external
    returns (bytes32 key, uint256 index, uint256 creditedAmount);

  // A rollup version to which the deposit pool is linked.
  function rollupVersion() external view returns (uint256);
}
