// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IDepositPool {
  // Deposits `amount` of `token` into the portal on behalf of `recipientCommitment` and pays the sender-funded fee
  // to `relayer`. The fee comes from the pool's own pinned fee store, so no caller supplies one.
  function relayedDeposit(address token, address relayer, uint256 amount, bytes32 recipientCommitment)
    external
    returns (bytes32 key, uint256 index, uint256 creditedAmount);

  // A rollup version to which the deposit pool is linked.
  function rollupVersion() external view returns (uint256);

  // The store the pool reads the sender-funded deposit fee from.
  function DEPOSIT_FEE_STORE() external view returns (address);
}
