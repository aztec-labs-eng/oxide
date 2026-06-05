// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

/**
 * @title Pool
 * @notice Placeholder for the tipped-withdrawal reward Pool. The Portal trusts this address
 *         to be the only caller allowed to submit tipped withdrawals and to drain accrued
 *         tips via `TEEPortal.release`. The actual accounting / batching / claim logic lives
 *         in follow-up tasks (Pool registration, batch withdrawal processing, prover claims);
 *         the contract exists today only so the Portal can pin its address as an immutable.
 */
contract Pool {}
