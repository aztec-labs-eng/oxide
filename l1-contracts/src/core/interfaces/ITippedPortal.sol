// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";
import {IOutbox} from "@aztec/core/interfaces/messagebridge/IOutbox.sol";

/**
 * @title ITippedPortal
 * @notice Generic interface every Portal exposes to the Atlatl Pool. The Pool drives processor
 *         reward accounting and prover-claim distribution; the Portal owns custody, message
 *         verification, and the per-operation payload format.
 */
interface ITippedPortal {
  /// @notice Portal-confirmed reward context. The Pool compares this against the caller-supplied
  ///         `subsidyContext` and reverts the batch on mismatch.
  /// @param `operationSelector`: 4-byte op tag the Portal attributes the reward to.
  /// @param `epochNumber`: the epoch the message was proven in.
  /// @param `messageLeafIndex` and `pathLength`: together pin the message's unique position within
  ///        the Outbox tree for the given epoch, from which the checkpoint index is derivable.
  /// @param `tip`: processor or prover tip the operation commits to.
  /// @param `policyData`: ABI-encoded Portal-specific input the subsidy manager consumes.
  struct RewardContext {
    bytes4 operationSelector;
    uint256 epochNumber;
    uint256 messageLeafIndex;
    uint256 pathLength;
    uint256 tip;
    bytes policyData;
  }

  /// @notice Underlying ERC20 the Portal escrows. The Pool enforces one Portal per token at
  ///         registration and caches this so reward releases route through the right rail.
  function UNDERLYING() external view returns (IERC20);

  /// @notice Pool the Portal pins as the only caller allowed to drive tipped-withdrawal
  ///         finalisation and prover-reward releases. Checked at Pool registration.
  function POOL() external view returns (address);

  function ROLLUP() external view returns (IRollup);

  function OUTBOX() external view returns (IOutbox);

  function ROLLUP_VERSION() external view returns (uint256);

  /// @notice L2 portal address paired with this Portal. It must never change.
  ///         The Pool reads it when rebuilding the `L2ToL1Msg` envelope a prover claim is against.
  function L2_PORTAL() external view returns (bytes32);

  /// @dev TODO(benesjan): Exposed just because of a hacky withdrawal subsidy
  function $frozen() external view returns (bool);

  /// @notice Pool-only entrypoint for finalising a withdrawal-shaped operation. The Portal
  ///         validates the operation described by `_processData` and returns a Portal-confirmed
  ///         `RewardContext` whose `tip` is the processor tip the message commits to.
  function processWithdrawal(bytes calldata _processData) external returns (RewardContext memory portalContext);

  /// @notice Validate Portal-specific prover-claim data and return the L2->L1 message *content*
  ///         plus the Portal-authoritative reward fields decoded from `_claimData`.
  /// @dev `_epochNumber` and `_proofLength` are the claim's advertised outbox coordinates. The Pool binds them to
  ///      the Outbox membership check, so the Portal may rely on them for its freeze gate without re-verifying.
  function consumeProverClaimContext(bytes calldata _claimData, uint256 _epochNumber, uint256 _proofLength)
    external
    returns (bytes32 messageContent, bytes4 operationSelector, uint256 tip, bytes memory policyData);

  /// @notice Release `_amount` of escrowed underlying to `_to`. Restricted to the Pool — the only
  ///         address allowed to drain accrued processor or prover tips out of the Portal's escrow.
  function release(uint256 _amount, address _to) external;
}
