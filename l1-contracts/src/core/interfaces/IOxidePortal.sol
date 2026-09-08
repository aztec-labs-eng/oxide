// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";

interface IOxidePortal is ITippedPortal, IOxidePortalDeposit {
  struct OxidePortalWithdrawPolicyData {
    address recipient;
    uint256 recipientAmount;
  }

  struct OxidePortalRefundFrozenNotesPolicyData {
    address recipient;
    uint256 recipientAmount;
    uint256 frozenNoteCount;
  }

  struct OxidePortalProverClaimPolicyData {
    address recipient;
    uint256 recipientAmount;
  }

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
    uint256 checkpointNumber;
    bytes32 withdrawalId;
    bytes teeSignature;
  }

  function approveTeePcr0(bytes32 _pcr0Hash) external;

  function verifyTeeCACert(bytes calldata _cert, bytes32 _parentCertHash) external returns (bytes32 certHash);

  function verifyTeeClientCert(bytes calldata _cert, bytes32 _parentCertHash) external returns (bytes32 certHash);

  function verifyTeeAttestationHash(bytes calldata _attestationTbs) external returns (bytes32 attestationTbsKeccak);

  function verifyTeeAttestationSig(bytes32 _attestationTbsKeccak, bytes calldata _signature, bytes32 _leafCertHash)
    external;

  function registerTee(
    bytes calldata _attestationTbs,
    bytes calldata _signature,
    bytes32 _teePubKeyX,
    bytes32 _teePubKeyY,
    bytes32 _encPubKeyX,
    bytes32 _encPubKeyY
  ) external returns (bytes32 key, uint256 index);

  function initialize(bytes32 _l2Portal) external;

  function freeze() external;

  function withdraw(WithdrawArgs calldata _args) external;

  function refundFrozenNotes(RefundFrozenNotesArgs calldata _args) external;

  function refundFrozenDeposit(RefundFrozenDepositArgs calldata _args) external;

  function refundUnprocessedDeposit(RefundUnprocessedDepositArgs calldata _args) external;

  function isTeeActive(address _tee) external view returns (bool);
}
