// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";

/**
 * @title IWithdrawalSubsidyManager
 * @notice Interface a withdrawal/prover subsidy manager exposes to the Atlatl Pool. The Pool consults a
 *         caller-selected manager during batch processing for per-message processor / prover subsidies, and drains
 *         accumulated subsidy through `release` at settle time.
 */
interface IWithdrawalSubsidyManager {
  /// @notice Extra processor subsidy to top up the per-withdrawal processor reward. The Pool
  ///         passes the running batch total so policy can taper or cut off at a budget.
  function withdrawalSubsidy(
    address _portal,
    ITippedPortal.RewardContext calldata _context,
    uint256 _totalProcessorSubsidy
  ) external view returns (uint256);

  /// @notice Extra prover subsidy to top up the withdrawal's prover-reward bucket. The Pool
  ///         passes the running batch total so policy can taper or cut off at a budget.
  function proverSubsidy(address _portal, ITippedPortal.RewardContext calldata _context, uint256 _totalProverSubsidy)
    external
    view
    returns (uint256);

  /// @notice Batch-level processor subsidy quoted after all operations have been processed.
  function batchWithdrawalSubsidy(
    address _portal,
    ITippedPortal.RewardContext[] memory _contexts,
    bool _allowingSkip,
    address _rewardRecipient
  ) external view returns (uint256);

  /// @notice Batch-level prover subsidy quoted after all claims have been processed.
  function batchProverSubsidy(
    address _portal,
    ITippedPortal.RewardContext[] memory _contexts,
    address _rewardRecipient
  ) external view returns (uint256);

  /// @notice Pay accumulated subsidy out of the manager to `_to`. The Pool calls this once per batch with the
  ///         per-token totals it accrued through `withdrawalSubsidy` / `proverSubsidy`.
  function release(IERC20 _token, uint256 _amount, address _to) external;
}
