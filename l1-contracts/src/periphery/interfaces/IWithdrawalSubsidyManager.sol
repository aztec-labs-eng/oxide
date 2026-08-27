// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

interface IWithdrawalSubsidyManager {
  enum Operation {
    Withdrawal,
    Refund
  }

  struct Context {
    Operation operation;
    uint256 pathLength;
    uint256 measuredGasUsed;
  }

  function PORTAL() external view returns (address);

  function EXECUTOR() external view returns (address);

  function TOKEN() external view returns (IERC20);

  function withdrawalSubsidy(Context calldata _context) external view returns (uint256);

  function claimWithdrawalSubsidy(Context calldata _context) external returns (uint256 subsidy);

  function batchProverSubsidy(uint256 _numClaims) external view returns (uint256);
}
