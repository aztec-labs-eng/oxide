// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ITippedPortal} from "./interfaces/ITippedPortal.sol";

/**
 * @title SubsidyManager
 * @notice Stub of the governance-controlled subsidy budget the Pool consults while processing
 *         batches. Every query returns 0 and no funds are held — actual policy (per-portal/per-
 *         operation targets, caps, budgets) lands in a follow-up PR. Exists today so the Pool can
 *         bind to a stable interface.
 */
contract SubsidyManager {
  error NoSubsidyFunds();

  /// @notice Extra processor subsidy to top up the per-withdrawal processor reward. The Pool
  ///         passes the running batch total so policy can taper or cut off at a budget.
  function withdrawalSubsidy(
    address, /* _portal */
    ITippedPortal.RewardContext calldata, /* _context */
    uint256 /* _totalProcessorSubsidy */
  )
    external
    pure
    returns (uint256)
  {
    return 0;
  }

  /// @notice Extra prover subsidy to top up the withdrawal's prover-reward bucket. The Pool
  ///         passes the running batch total so policy can taper or cut off at a budget. Subsidy
  ///         is bucket-wide, not per-prover; the Pool splits it pro-rata using the same share
  ///         fraction as the user-funded prover tip.
  function proverSubsidy(
    address, /* _portal */
    ITippedPortal.RewardContext calldata, /* _context */
    uint256 /* _totalProverSubsidy */
  )
    external
    pure
    returns (uint256)
  {
    return 0;
  }

  /// @notice Pay accumulated subsidy out of the SubsidyManager to `_to`. Stubbed at zero — any
  ///         non-zero amount means the Pool tried to draw from a budget that doesn't exist yet.
  function release(
    IERC20,
    /* _token */
    uint256 _amount,
    address /* _to */
  )
    external
    pure
  {
    require(_amount == 0, NoSubsidyFunds());
  }
}
