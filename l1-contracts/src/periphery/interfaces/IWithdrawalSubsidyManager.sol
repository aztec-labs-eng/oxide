// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

interface IWithdrawalSubsidyManager {
  function batchWithdrawalSubsidy(
    address _portal,
    uint256 _numNonRevertedOperations,
    uint256 _totalPathLength,
    uint256 _measuredGasUsed
  ) external view returns (uint256);

  function batchProverSubsidy(
    address _portal,
    uint256 _numNonRevertedOperations,
    uint256 _totalPathLength,
    uint256 _measuredGasUsed
  ) external view returns (uint256);

  /// @notice Pay the quoted subsidy out of the manager to `_to`. The Pool calls this once per batch.
  function release(IERC20 _token, uint256 _amount, address _to) external;
}
