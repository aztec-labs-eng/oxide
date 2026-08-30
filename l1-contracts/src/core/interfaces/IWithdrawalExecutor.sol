// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IWithdrawalExecutor {
  function execute(uint256 _amount, bytes calldata _userPayload, bytes calldata _relayerPayload) external;
}
