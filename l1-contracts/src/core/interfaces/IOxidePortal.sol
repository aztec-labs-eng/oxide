// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";

interface IOxidePortal is ITippedPortal, IOxidePortalDeposit {
  /// @notice Subsidy-policy input shared by every withdrawal-shape operation.
  struct OxidePortalWithdrawPolicyData {
    address recipient;
    uint256 recipientAmount;
  }

  /// @notice Extended subsidy-policy input for `refundFrozenNotes`.
  struct OxidePortalRefundFrozenNotesPolicyData {
    address recipient;
    uint256 recipientAmount;
    uint256 frozenNoteCount;
  }

  /// @notice Subsidy-policy input for prover-claim paths.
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

  /// @notice Arguments for a withdraw-shape prover claim. `checkpointNumber` is the archive anchor
  ///         of the TEE finalization signature — can be different from the message's own
  ///         checkpoint, which the Pool carries as `ProverClaim.checkpointNumber`.
  struct ProverClaimArgs {
    WithdrawContent content;
    uint256 checkpointNumber;
    bytes32 withdrawalId;
    bytes teeSignature;
  }

  function approveTeePcr0(bytes32 _pcr0Hash) external;

  function verifyTeeCACert(bytes calldata _cert, bytes32 _parentCertHash) external returns (bytes32 certHash);

  function verifyTeeClientCert(bytes calldata _cert, bytes32 _parentCertHash) external returns (bytes32 certHash);

  /// @notice Stage 1 of the attestation pre-verify: compute and cache SHA-384(attestationTbs).
  ///         Returns `keccak256(attestationTbs)` — pass it to `verifyTeeAttestationSig` next.
  function verifyTeeAttestationHash(bytes calldata _attestationTbs) external returns (bytes32 attestationTbsKeccak);

  /// @notice Stage 2 of the attestation pre-verify: ECDSA-P384 over the staged SHA-384 hash
  ///         against the leaf cert's pubkey. Requires `verifyTeeAttestationHash` to have run
  ///         (so `_attestationTbsKeccak`'s SHA-384 is cached) and `verifyTeeClientCert` to have
  ///         staged the leaf cert.
  function verifyTeeAttestationSig(bytes32 _attestationTbsKeccak, bytes calldata _signature, bytes32 _leafCertHash)
    external;

  /**
   * @notice Permissionlessly register a TEE by submitting its Nitro attestation.
   * @dev `_teePubKeyX/Y` is the enclave's secp256k1 signing key — the single key behind both the per-note
   *      attestations L2 verifies and the L1 finalisation signatures recovered via `ECDSA.recover`. `_encPubKeyX/Y`
   *      are the affine coordinates of its P-256 HPKE recipient key, which clients reassemble into the 65-byte
   *      uncompressed SEC1 encoding (`0x04 || X || Y`) before sealing. The eth address that keys the registration is
   *      derived from the signing key, so the caller does not supply it. All four keys must match the attestation's
   *      `user_data` commitment.
   */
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

  /// @notice Refund directly from notes proven against a frozen archive.
  function refundFrozenNotes(RefundFrozenNotesArgs calldata _args) external;

  /// @notice Refund an L1 deposit that was not spent before the portal froze.
  function refundFrozenDeposit(RefundFrozenDepositArgs calldata _args) external;

  /// @notice Refund an L1 deposit whose L1->L2 message landed in the L1 inbox but was never absorbed into a proven L2
  ///         block before the rollup got frozen.
  function refundUnprocessedDeposit(RefundUnprocessedDepositArgs calldata _args) external;

  function isTeeActive(address _tee) external view returns (bool);
}
