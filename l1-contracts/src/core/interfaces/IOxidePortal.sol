// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {IERC20} from "@oz/token/ERC20/IERC20.sol";
import {IProverSubsidyManager} from "@core/interfaces/IProverSubsidyManager.sol";
import {ProverClaimLib} from "@core/lib/ProverClaimLib.sol";
import {IRollup} from "@aztec/core/interfaces/IRollup.sol";

interface IOxidePortal is IOxidePortalDeposit {
  struct WithdrawContent {
    address recipient;
    uint256 amount;
    uint256 processorTip;
    uint256 proverTip;
    uint256 randomness;
  }

  struct WithdrawArgs {
    WithdrawContent content;
    uint256 epochNumber;
    uint256 numCheckpointsInEpoch;
    uint256 leafIndex;
    bytes32[] path;
    uint256 checkpointNumber;
    bytes32 withdrawalId;
    bytes teeSignature;
  }

  struct RefundFrozenNotesArgs {
    address recipient;
    uint256 amount;
    uint256 processorTip;
    bytes32[] nullifiers;
    bytes proof;
    bytes teeSignature;
  }

  struct RefundFrozenDepositArgs {
    address recipient;
    uint256 amount;
    uint256 processorTip;
    bytes32 siloedNullifier;
    bytes proof;
    bytes teeSignature;
  }

  struct RefundUnprocessedDepositArgs {
    address recipient;
    uint256 amount;
    uint256 processorTip;
    bytes32 siloedNullifier;
    bytes32 messageHash;
    uint256 messageLeafIndex;
    bytes32[] inboxSiblingPath;
    bytes proof;
    bytes teeSignature;
  }

  struct ProverClaimArgs {
    WithdrawContent content;
    /// @dev Checkpoint whose archive root anchors the TEE finalization signature. The TEE may sign
    ///      any proven checkpoint whose archive covers the burn, so this is independent of
    ///      `ProverTipClaim.proof.checkpointNumber` (the burn's own checkpoint). The two differ
    ///      when the signature anchors a later snapshot, such as the freeze checkpoint.
    uint256 checkpointNumber;
    bytes32 withdrawalId;
    bytes teeSignature;
  }

  struct ProverTipClaim {
    ProverClaimArgs args;
    ProverClaimLib.ProverClaim proof;
  }

  function UNDERLYING() external view returns (IERC20);

  function ROLLUP_VERSION() external view returns (uint256);

  function ROLLUP() external view returns (IRollup);

  function L2_TOKEN() external view returns (bytes32);

  function $frozen() external view returns (bool);

  function freeze() external;

  function withdraw(WithdrawArgs calldata _args) external;

  /**
   * @notice Refund directly from notes proven against a frozen archive.
   */
  function refundFrozenNotes(RefundFrozenNotesArgs calldata _args) external;

  /**
   * @notice Refund an L1 deposit that was not spent before the portal froze.
   */
  function refundFrozenDeposit(RefundFrozenDepositArgs calldata _args) external;

  /**
   * @notice Refund an L1 deposit whose L1->L2 message landed in the L1 inbox but was never absorbed into a proven L2
   * block before the rollup got frozen.
   */
  function refundUnprocessedDeposit(RefundUnprocessedDepositArgs calldata _args) external;

  function claimProverTips(IProverSubsidyManager _subsidyManager, ProverTipClaim[] calldata _claims)
    external
    returns (uint256 totalSubsidy);

  function prepareFirstProver(uint256 _checkpointNumber, address _prover) external;

  function recordFirstProver(uint256 _checkpointNumber, uint256 _proofLength, address _prover) external;
}
