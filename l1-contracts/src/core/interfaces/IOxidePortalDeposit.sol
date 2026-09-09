// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IOxidePortalDeposit {
  function deposit(bytes32 recipientCommitment, uint256 amount)
    external
    returns (bytes32 key, uint256 index, uint256 creditedAmount);
}
