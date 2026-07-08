// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

// TODO(benesjan): rename — the implementing contract is `Pool`, not `DepositPool`, so this name suggests a contract
// that doesn't exist.
interface IDepositPool {
  // Deposits `amount` of `token` into the portal on behalf of `recipientHash` while charging a tip for `relayer` and
  // subsidizing the deposit with `subsidyManager`. Deposit fee is defined by resolver at resolution time
  // by providing the `depositFeeStore` address.
  // TODO(benesjan): rename — the relayer reward is a mandatory fee from `depositFeeStore`, not a caller-chosen tip;
  // `relayedDeposit` fits better.
  function tippedDeposit(
    address token,
    address relayer,
    uint256 amount,
    bytes32 recipientHash,
    address subsidyManager,
    address depositFeeStore
  ) external returns (bytes32 key, uint256 index, uint256 forwardedAmount);

  // A rollup version to which the deposit pool is linked.
  function rollupVersion() external view returns (uint256);
}
