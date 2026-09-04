// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IDepositPool {
  // Deposits `amount` of `token` into the portal on behalf of `recipientCommitment` and pays the sender-funded fee
  // to `relayer`. Deposit fee is defined by resolver at resolution time by providing the `depositFeeStore` address.
  // `subsidyManager` is the manager the sweep names and is carried for it alone: a subsidy is a refund of gas the
  // sweep measurably burnt, and only something enclosing the whole sweep can measure that, so it is quoted and paid
  // by `DepositSubsidyManager.sweepForSubsidy` rather than here. Callable only by a SIPA contract.
  function relayedDeposit(
    address token,
    address relayer,
    uint256 amount,
    bytes32 recipientCommitment,
    address subsidyManager,
    address depositFeeStore
  ) external returns (bytes32 key, uint256 index, uint256 creditedAmount);

  // A rollup version to which the deposit pool is linked.
  function rollupVersion() external view returns (uint256);
}
