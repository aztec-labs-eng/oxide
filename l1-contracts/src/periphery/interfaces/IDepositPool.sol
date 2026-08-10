// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IDepositPool {
  // Deposits `amount` of `token` into the portal on behalf of `recipientCommitment` while charging a fee for `relayer`
  // and subsidizing the deposit with `subsidyManager`. Deposit fee is defined by resolver at resolution time
  // by providing the `depositFeeStore` address. Callable only by a SIPA contract. `creditedAmount` is the
  // L2-credited amount the portal reports: the swept amount minus the fee and the FPC funding cut.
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
