// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/**
 * @title ITippedPortal
 * @notice Generic interface every Portal exposes to the Atlatl Pool. The Pool drives processor
 *         reward accounting and prover-claim distribution; the Portal owns custody, message
 *         verification, and the per-operation payload format.
 */
interface ITippedPortal {
  /// @notice Portal-confirmed reward context returned by `processWithdrawal`. The Pool compares
  ///         this against the caller-supplied `subsidyContext` and reverts the batch on mismatch.
  /// @dev `operationSelector` is the 4-byte op tag the Portal is willing to attribute the reward
  ///       to (e.g. a refund vs a plain withdrawal). `epochNumber` and `checkpointNumber` are the
  ///       proven anchor that made the message consumable. `messageLeafIndex` is the index of the
  ///       message in the outHash tree. `tip` is the processor tip the operation commits to.
  struct RewardContext {
    bytes4 operationSelector;
    uint256 epochNumber;
    uint256 checkpointNumber;
    uint256 messageLeafIndex;
    uint256 tip;
  }

  /// @notice Underlying ERC20 the Portal escrows. The Pool enforces one Portal per token at
  ///         registration and caches this so reward releases route through the right rail.
  function UNDERLYING() external view returns (IERC20);

  /// @notice Pool the Portal pins as the only caller allowed to drive tipped-withdrawal
  ///         finalisation and prover-reward releases. Checked at Pool registration.
  function POOL() external view returns (address);

  /// @notice L2 portal address paired with this Portal. It must never change.
  ///         The Pool reads it when rebuilding the `L2ToL1Msg` envelope a prover claim is against.
  function L2_PORTAL() external view returns (bytes32);

  /// @notice Pool-only entrypoint for finalising a withdrawal-shaped operation. The Portal
  ///         validates the operation described by `_processData` and returns a Portal-confirmed
  ///         `RewardContext` whose `tip` is the processor tip the message commits to.
  function processWithdrawal(bytes calldata _processData) external returns (RewardContext memory portalContext);

  /// @notice Validate Portal-specific prover-claim data and return the L2->L1 message *content*
  ///         plus a Portal-confirmed `RewardContext`. Portal-specific validation (e.g. the
  ///         Oxide-style Portal's TEE-signature check and post-freeze epoch gate) lives here; the
  ///         Pool rebuilds the standard `L2ToL1Msg` envelope around `messageContent`, compares
  ///         `portalContext` against the caller-supplied subsidy context, and runs the
  ///         claim-tracking checks.
  function consumeProverClaimContext(bytes calldata _claimData)
    external
    returns (bytes32 messageContent, RewardContext memory portalContext);

  /// @notice Release `_amount` of escrowed underlying to `_to`. Restricted to the Pool — the only
  ///         address allowed to drain accrued processor or prover tips out of the Portal's escrow.
  ///         The Portal may cap the total released per transaction at the tips accrued by the
  ///         operations it processed in that same transaction.
  function release(uint256 _amount, address _to) external;
}
