// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IDepositPool {
  // Deposits `amount` of `token` into the portal on behalf of `recipientCommitment` and pays the sender-funded fee
  // to `relayer`. Deposit fee is defined by resolver at resolution time by providing the `depositFeeStore` address.
  // Callable only by a SIPA contract.
  function relayedDeposit(
    address token,
    address relayer,
    uint256 amount,
    bytes32 recipientCommitment,
    address depositFeeStore
  ) external returns (bytes32 key, uint256 index, uint256 creditedAmount);

  // A rollup version to which the deposit pool is linked.
  function rollupVersion() external view returns (uint256);
}
