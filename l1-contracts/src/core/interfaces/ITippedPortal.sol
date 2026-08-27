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
  /// @notice Underlying ERC20 the Portal escrows. The Pool enforces one Portal per token at
  ///         registration and caches this so reward releases route through the right rail.
  function UNDERLYING() external view returns (IERC20);

  /// @notice Pool the Portal pins as the only caller allowed to drive tipped-withdrawal
  ///         finalisation and prover-reward releases. Checked at Pool registration.
  function POOL() external view returns (address);

  /// @notice L2 portal address paired with this Portal. It must never change.
  ///         The Pool reads it when rebuilding the `L2ToL1Msg` envelope a prover claim is against.
  function L2_PORTAL() external view returns (bytes32);

  /// @dev TODO(benesjan): Exposed just because of a hacky withdrawal subsidy
  function $frozen() external view returns (bool);

  /// @notice Finalize a withdrawal-shaped operation and return its processor tip.
  function processWithdrawal(bytes calldata _processData) external returns (uint256 processorTip);

  /// @notice Validate prover-claim data and return the message content and prover tip.
  function consumeProverClaimContext(bytes calldata _claimData, uint256 _epochNumber, uint256 _proofLength)
    external
    returns (bytes32 messageContent, uint256 tip);

  /// @notice Release `_amount` of escrowed underlying to `_to`. Restricted to the Pool — the only
  ///         address allowed to drain accrued processor or prover tips out of the Portal's escrow.
  function release(uint256 _amount, address _to) external;
}
