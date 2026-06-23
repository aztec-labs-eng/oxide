// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

import {IDepositFeeStore} from "./IDepositFeeStore.sol";

interface IDepositPool {
  // Deposits `amount` of `token` into the portal on behalf of `recipientHash` while charging a tip for `relayer` and
  // subsidizing the deposit with `subsidyManager`.
  function tippedDeposit(
    address token,
    address relayer,
    uint256 amount,
    bytes32 recipientHash,
    address subsidyManager,
    IDepositFeeStore depositFeeStore
  ) external returns (bytes32 key, uint256 index, uint256 forwardedAmount);

  // A rollup version to which the deposit pool is linked.
  function rollupVersion() external view returns (uint256);
}
