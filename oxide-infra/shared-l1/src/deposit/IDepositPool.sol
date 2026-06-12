// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IDepositPool {
  // Reject if amount < deposit fee for the given token.
  // Tip the relayer at least the minimum tip for the given token.
  // The difference between deposit fee and minimum tip is subsidized by the pool.
  // Send the remaining amount to the portal and return back the key and index.
  // The subsidy manager funds the difference between the minimum tip and the deposit fee.
  function tippedDeposit(address token, address relayer, uint256 amount, bytes32 recipientHash, address subsidyManager)
    external
    returns (bytes32 key, uint256 index);

  // Every subsidy pool is linked to a given rollup version.
  function rollupVersion() external view returns (uint32);
}
