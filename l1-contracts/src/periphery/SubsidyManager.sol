// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {ISubsidyManager} from "./interfaces/ISubsidyManager.sol";
import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";

/**
 * @title SubsidyManager
 * @notice Stub of the governance-controlled subsidy budget the Pool consults while processing
 *         batches. Every query returns 0 and no funds are held — actual policy (per-portal/per-
 *         operation targets, caps, budgets) lands in a follow-up PR. Exists today so the Pool can
 *         bind to a stable interface.
 */
contract SubsidyManager is ISubsidyManager {
  error NoSubsidyFunds();

  function withdrawalSubsidy(
    address, /* _portal */
    ITippedPortal.RewardContext calldata, /* _context */
    uint256 /* _totalProcessorSubsidy */
  )
    external
    pure
    override
    returns (uint256)
  {
    return 0;
  }

  function proverSubsidy(
    address, /* _portal */
    ITippedPortal.RewardContext calldata, /* _context */
    uint256 /* _totalProverSubsidy */
  )
    external
    pure
    override
    returns (uint256)
  {
    return 0;
  }

  function depositSubsidy(
    address, /* _portal */
    IERC20, /* _token */
    uint256 /* _fee */
  )
    external
    pure
    override
    returns (uint256)
  {
    return 0;
  }

  function release(
    IERC20, /* _token */
    uint256 _amount,
    address /* _to */
  )
    external
    pure
    override
  {
    require(_amount == 0, NoSubsidyFunds());
  }
}
