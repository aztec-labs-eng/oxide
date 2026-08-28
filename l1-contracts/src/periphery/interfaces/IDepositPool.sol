// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @notice Compatibility interface for SIPAs that route deposits through a DepositGateway.
interface IDepositPool {
  /// @notice Deposit the caller's approved funds for `_recipientCommitment`. The route pays the relayer fee and
  /// subsidy.
  function relayedDeposit(
    address token,
    address relayer,
    uint256 amount,
    bytes32 recipientCommitment,
    address subsidyManager,
    address depositFeeStore
  ) external returns (bytes32 key, uint256 index, uint256 creditedAmount);

  /// @notice Return the rollup version that the deposit route serves.
  function rollupVersion() external view returns (uint256);
}
