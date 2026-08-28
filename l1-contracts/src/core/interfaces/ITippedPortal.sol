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
  /// @notice Underlying ERC20 the Portal escrows. The Pool enforces one Portal per token at
  ///         registration and caches this so reward releases route through the right rail.
  function UNDERLYING() external view returns (IERC20);

  /// @notice Pool the Portal pins as the only caller allowed to drive tipped-withdrawal
  ///         finalisation and prover-reward releases. Checked at Pool registration.
  function POOL() external view returns (address);

  function ROLLUP() external view returns (IRollup);

  function OUTBOX() external view returns (IOutbox);

  function ROLLUP_VERSION() external view returns (uint256);

  /// @notice Pool-only entrypoint for finalising a withdrawal-shaped operation. The Portal
  ///         validates the operation described by `_processData` and returns its processor tip.
  function processWithdrawal(bytes calldata _processData) external returns (uint256 processorTip);

  /// @notice Release `_amount` of escrowed underlying to `_to`. Restricted to the Pool — the only
  ///         address allowed to drain accrued processor or prover tips out of the Portal's escrow.
  function release(uint256 _amount, address _to) external;
}
