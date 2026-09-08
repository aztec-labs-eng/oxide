// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IERC20} from "@oz/token/ERC20/IERC20.sol";

interface ITippedPortal {
  struct RewardContext {
    bytes4 operationSelector;
    uint256 epochNumber;
    uint256 messageLeafIndex;
    uint256 pathLength;
    uint256 tip;
    bytes policyData;
  }

  function UNDERLYING() external view returns (IERC20);

  function POOL() external view returns (address);

  function L2_PORTAL() external view returns (bytes32);

  function $frozen() external view returns (bool);

  function processWithdrawal(bytes calldata _processData) external returns (RewardContext memory portalContext);

  function consumeProverClaimContext(bytes calldata _claimData, uint256 _epochNumber, uint256 _proofLength)
    external
    returns (bytes32 messageContent, bytes4 operationSelector, uint256 tip, bytes memory policyData);

  function release(uint256 _amount, address _to) external;
}
