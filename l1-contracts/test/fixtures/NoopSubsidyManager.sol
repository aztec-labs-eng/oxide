// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IDepositSubsidyManager} from "@periphery/interfaces/IDepositSubsidyManager.sol";
import {IWithdrawalSubsidyManager} from "@periphery/interfaces/IWithdrawalSubsidyManager.sol";

/// @notice Constant-gas subsidy manager that quotes no subsidy and ignores its inputs. Used to measure the
///         Pool's own per-op / batch-framing gas in isolation: the Pool exercises its real subsidy-manager call
///         sites, but the callee's work is O(1) and independent of batch contents, so nothing the actual
///         manager does (per-context decode, balance reads, the O(N^2) cold-recipient reconstruction) leaks
///         into the measured Pool figure. Since `subsidyManager` is a runtime argument to the Pool, its gas
///         model must be manager-agnostic.
contract NoopSubsidyManager is IWithdrawalSubsidyManager, IDepositSubsidyManager {
  function withdrawalSubsidy(address, ITippedPortal.RewardContext calldata, uint256) external pure returns (uint256) {
    return 0;
  }

  function proverSubsidy(address, ITippedPortal.RewardContext calldata, uint256) external pure returns (uint256) {
    return 0;
  }

  function batchWithdrawalSubsidy(address, ITippedPortal.RewardContext[] memory, bool, address)
    external
    pure
    returns (uint256)
  {
    return 0;
  }

  function batchProverSubsidy(address, ITippedPortal.RewardContext[] memory, address) external pure returns (uint256) {
    return 0;
  }

  function depositSubsidy(address, IERC20, uint256) external pure returns (uint256) {
    return 0;
  }

  function release(IERC20, uint256, address) external override(IWithdrawalSubsidyManager, IDepositSubsidyManager) {}
}
