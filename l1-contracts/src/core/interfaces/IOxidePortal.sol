// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";
import {IProverSubsidyManager} from "@core/interfaces/IProverSubsidyManager.sol";

interface IOxidePortal is ITippedPortal, IOxidePortalDeposit {
  /// @notice Portal-specific subsidy-policy input for every withdrawal-shape operation. `recipientAmount` is the
  ///         net after tips, but includes the FPC funding cut.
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

  /// @notice Typed evidence for one prover-tip claim.
  /// @param args The withdrawal commitment and its archive-signature evidence.
  /// @param path The Outbox proof for `messageLeafIndex` in `epochNumber`.
  /// @param proofLength The length of the proof that inserted the claimed Outbox root.
  /// @param messageCheckpointNumber The checkpoint that contains the claimed L2-to-L1 message.
  /// @param epochNumber The claimed Outbox epoch.
  /// @param messageLeafIndex The claimed message position in the epoch Outbox tree.
  struct ProverClaim {
    ProverClaimArgs args;
    bytes32[] path;
    uint256 proofLength;
    uint256 messageCheckpointNumber;
    uint256 epochNumber;
    uint256 messageLeafIndex;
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
   * @dev The attestation's `user_data` is a SHA-256 commitment to:
   *        domain || teePubKeyX || teePubKeyY || encPubKeyX || encPubKeyY
   *      `_teePubKeyX/Y` is the enclave's secp256k1 signing public key (single key for everything
   *      the enclave signs — per-note attestations verified on L2 via `k1_verify` and L1
   *      withdrawal finalisation signatures recovered via `ECDSA.recover`). `_encPubKeyX/Y` are
   *      the affine coordinates of the enclave's P-256 HPKE recipient key — clients reassemble
   *      them into the 65-byte uncompressed SEC1 encoding (`0x04 || X || Y`) before sealing.
   *      The L1 eth address used as the registration storage key and as the ECDSA-recover
   *      identity is derived from `(pubKeyX || pubKeyY)` via keccak; the caller does not supply
   *      it.
   *
   *      Deployment context (portal address, chain id, L2 portal, rollup version, etc.) is not
   *      repeated in `user_data`; it is hard-coded into the enclave image and therefore committed
   *      by the approved PCR0 measurement.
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

  /// @notice Claim prover tips for withdrawals proven by `msg.sender`.
  /// @dev `_subsidyManager` can be the zero address when prover subsidy is disabled.
  function claimProverTips(ProverClaim[] calldata _claims, IProverSubsidyManager _subsidyManager)
    external
    returns (uint256 totalSubsidy);

  /// @notice Stage first-prover capture before a Rollup proof submission.
  function prepareFirstProver(uint256 _checkpointNumber, address _prover) external;

  /// @notice Record first-prover capture after a Rollup proof submission.
  function recordFirstProver(uint256 _checkpointNumber, uint256 _proofLength, address _prover) external;

  function isTeeActive(address _tee) external view returns (bool);
}
