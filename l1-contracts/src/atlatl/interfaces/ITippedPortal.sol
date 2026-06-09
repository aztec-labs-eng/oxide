// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

/**
 * @title ITippedPortal
 * @notice Generic interface every Portal exposes to the Atlatl Pool. The Pool drives processor
 *         reward accounting and prover-claim distribution; the Portal owns custody, message
 *         verification, and the per-operation payload format.
 *
 *         Atlatl does not enforce a canonical withdrawal-content layout: `processData` and
 *         `claimData` are opaque blobs interpreted only by the Portal. The Portal returns a
 *         Portal-confirmed reward context the Pool checks against the caller-supplied subsidy
 *         context.
 */
interface ITippedPortal {
  /// @notice Portal-confirmed reward context returned by `processWithdrawal` and
  ///         `validateProverClaim`. The Pool compares this against the caller-supplied
  ///         `subsidyContext` and reverts the batch on mismatch.
  /// @dev `operationSelector` is the 4-byte op tag the Portal is willing to attribute the reward
  ///       to (e.g. a refund vs a plain withdrawal). `epochNumber` and `checkpointNumber` are the
  ///       proven anchor that made the message consumable. `messageLeafIndex` is the index of the
  ///       message in the outHash tree, used by the prover-claim flow to derive checkpoint
  ///       position. `tip` is the processor or prover tip the operation commits to — context use
  ///       at the call site (processor vs prover) disambiguates which one.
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

  /// @notice Pool-only entrypoint for finalising a withdrawal-shaped operation. The Portal
  ///         validates the operation described by `_processData` and returns a Portal-confirmed
  ///         `RewardContext` whose `tip` is the processor tip the message commits to.
  function processWithdrawal(bytes calldata _processData) external returns (RewardContext memory portalContext);

  /// @notice Pool-only view: validate that the prover-claim payload anchors to a real outbox
  ///         insertion from the specified checkpoint. Returns the unique `claimId` the Pool uses
  ///         to track per-prover claims and a Portal-confirmed `RewardContext` whose `tip` is the
  ///         prover tip the message commits to.
  function validateProverClaim(bytes calldata _claimData)
    external
    view
    returns (bytes32 claimId, RewardContext memory portalContext);

  /// @notice Release `_amount` of escrowed underlying to `_to`. Restricted to the Pool — the only
  ///         address allowed to drain accrued processor or prover tips out of the Portal's escrow.
  function release(uint256 _amount, address _to) external;
}
