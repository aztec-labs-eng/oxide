// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/// @title IWithdrawalSubsidyManager
/// @notice Tops up what a relayer earns for driving withdrawals, refunds and prover claims through the Pool, so
///         relaying stays worth doing when gas is expensive. The Pool quotes a batch, then releases what it quoted.
interface IWithdrawalSubsidyManager {
  /// @notice Quote the subsidy a batch of withdrawals or refunds earns.
  /// @param _portal Portal the batch was processed against.
  /// @param _numNonRevertedOperations Operations in the batch that succeeded.
  /// @param _totalPathLength Merkle path steps across those operations.
  /// @param _measuredGasUsed Gas the batch burnt, less the gas spent on operations that reverted.
  /// @return Subsidy in the portal's underlying token, never more than the balance the manager holds.
  function batchWithdrawalSubsidy(
    address _portal,
    uint256 _numNonRevertedOperations,
    uint256 _totalPathLength,
    uint256 _measuredGasUsed
  ) external view returns (uint256);

  /// @notice Quote the subsidy a batch of prover claims earns.
  /// @param _numClaims Claims in the batch.
  /// @return Subsidy in the portal's underlying token, never more than the balance the manager holds.
  function batchProverSubsidy(uint256 _numClaims) external view returns (uint256);

  /// @notice Pay the quoted subsidy out to `_to`. The Pool calls this once per batch.
  /// @param _token Token to pay in; must be the one this manager holds.
  /// @param _amount Amount to pay.
  /// @param _to Recipient.
  function release(IERC20 _token, uint256 _amount, address _to) external;
}
