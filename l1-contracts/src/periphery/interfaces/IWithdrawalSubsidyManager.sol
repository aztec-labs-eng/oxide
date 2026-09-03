// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IProverSubsidyManager} from "@core/interfaces/IProverSubsidyManager.sol";

interface IWithdrawalSubsidyManager is IProverSubsidyManager {
  function batchWithdrawalSubsidy(
    address _portal,
    uint256 _numNonRevertedOperations,
    uint256 _totalPathLength,
    uint256 _measuredGasUsed
  ) external view returns (uint256);
}
