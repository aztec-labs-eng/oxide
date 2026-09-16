// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

interface IWithdrawalExecutor {
  enum Flow {
    Withdrawal,
    FrozenNotesRefund,
    FrozenDepositRefund,
    UnprocessedDepositRefund
  }

  function execute(Flow _flow, uint256 _amount, bytes calldata _userPayload, bytes calldata _relayerPayload) external;
}
