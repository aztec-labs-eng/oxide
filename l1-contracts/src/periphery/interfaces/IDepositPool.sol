// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @title IDepositPool
/// @notice The part of the deposit pool a SIPA drives when its balance is swept to L2.
interface IDepositPool {
  /// @notice Bridge `amount` of `token` to `recipientCommitment` on L2, paying `fee` of it to `relayer`.
  /// @dev The caller must have approved the pool for `amount`, and `amount` must exceed `fee`: the fee is paid out
  ///      of the deposit, not on top of it. The pool has no caller gate, so the fee is whatever the caller passes;
  ///      a SIPA passes the fee its implementation pins, which is also the figure a subsidy is sized against.
  /// @param token Token pulled from the caller.
  /// @param relayer Account paid `fee`.
  /// @param amount Amount pulled from the caller, `fee` included.
  /// @param recipientCommitment L2 recipient credited with the rest.
  /// @param fee The relayer's cut of `amount`.
  /// @return key Inbox message key of the deposit.
  /// @return index Inbox leaf index of the deposit.
  /// @return creditedAmount Amount credited on L2.
  function relayedDeposit(address token, address relayer, uint256 amount, bytes32 recipientCommitment, uint256 fee)
    external
    returns (bytes32 key, uint256 index, uint256 creditedAmount);

  /// @notice Rollup version this pool bridges into.
  function rollupVersion() external view returns (uint256);
}
