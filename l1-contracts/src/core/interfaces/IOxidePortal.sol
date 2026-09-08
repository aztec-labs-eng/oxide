// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

import {ITippedPortal} from "@core/interfaces/ITippedPortal.sol";
import {IOxidePortalDeposit} from "@core/interfaces/IOxidePortalDeposit.sol";

/**
 * @title IOxidePortal
 * @notice The Oxide portal: deposits into Aztec, withdrawals out of it, the registry of TEEs whose signatures
 *         authorise those withdrawals, and the refund routes that open once the portal is frozen.
 */
interface IOxidePortal is ITippedPortal, IOxidePortalDeposit {
  /// @notice Subsidy-policy input for a withdrawal-shaped operation.
  /// @dev `recipientAmount` is net of tips but still includes the FPC funding cut.
  struct OxidePortalWithdrawPolicyData {
    address recipient;
    uint256 recipientAmount;
  }

  /// @notice Subsidy-policy input for `refundFrozenNotes`, which is priced per note refunded.
  struct OxidePortalRefundFrozenNotesPolicyData {
    address recipient;
    uint256 recipientAmount;
    uint256 frozenNoteCount;
  }

  /// @notice Subsidy-policy input for a prover claim.
  struct OxidePortalProverClaimPolicyData {
    address recipient;
    uint256 recipientAmount;
  }

  /// @notice The payout terms a withdrawal commits to on L2. These fields are hashed into the L2->L1 message, so
  ///         they cannot be altered on L1.
  /// @dev `randomness` makes otherwise identical withdrawals distinct messages.
  struct WithdrawContent {
    address recipient;
    uint256 amount;
    uint256 processorTip;
    uint256 proverTip;
    uint256 randomness;
  }

  /// @notice Arguments to `withdraw`.
  /// @dev `epochNumber`, `numCheckpointsInEpoch`, `leafIndex` and `path` locate the message in the outbox.
  ///      `checkpointNumber` selects the archive root the TEE signed over. `withdrawalId` is the portal's own
  ///      replay key, independent of outbox leaf consumption.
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

  /// @notice Arguments to `refundFrozenNotes`. One proof may refund several notes, one nullifier each.
  struct RefundFrozenNotesArgs {
    address recipient;
    uint256 amount;
    uint256 processorTip;
    bytes32[] nullifiers;
    bytes proof;
    bytes teeSignature;
  }

  /// @notice Arguments to `refundFrozenDeposit`.
  /// @dev `siloedNullifier` is the L2 nullifier the deposit message would have produced when consumed; the portal
  ///      spends it so the same deposit cannot be refunded twice.
  struct RefundFrozenDepositArgs {
    address recipient;
    uint256 amount;
    uint256 processorTip;
    bytes32 siloedNullifier;
    bytes proof;
    bytes teeSignature;
  }

  /// @notice Arguments to `refundUnprocessedDeposit`.
  /// @dev `messageHash`, `messageLeafIndex` and `inboxSiblingPath` prove the deposit message reached the inbox,
  ///      which is all that happened to it before the freeze.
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

  /// @notice Arguments for a prover claim against a withdrawal.
  /// @dev `checkpointNumber` is the archive anchor of the TEE signature. It may differ from the checkpoint the
  ///      message itself sits in, which the Pool carries as `ProverClaim.checkpointNumber`.
  struct ProverClaimArgs {
    WithdrawContent content;
    uint256 checkpointNumber;
    bytes32 withdrawalId;
    bytes teeSignature;
  }

  /// @notice Allow enclaves running the image measured by `_pcr0Hash` to register as TEEs. Owner only.
  /// @dev Append-only: an approved measurement stays approved for the life of the portal. Withdrawing trust in an
  ///      image means freezing the portal and letting users refund.
  /// @param _pcr0Hash `keccak256` of the PCR0 bytes reported by the enclave.
  function approveTeePcr0(bytes32 _pcr0Hash) external;

  /// @notice Verify one AWS Nitro CA certificate ahead of time and cache the result.
  /// @dev Call once per cabundle intermediate, root first. Certificate verification is too expensive to fit
  ///      alongside the rest of `registerTee` in a single transaction.
  /// @param _cert DER-encoded certificate.
  /// @param _parentCertHash `keccak256` of the certificate that issued it, or zero for the AWS Nitro root.
  /// @return certHash `keccak256` of `_cert`, to pass as the next call's `_parentCertHash`.
  function verifyTeeCACert(bytes calldata _cert, bytes32 _parentCertHash) external returns (bytes32 certHash);

  /// @notice Verify the enclave's own certificate ahead of time and cache the result.
  /// @dev Every cabundle intermediate must already be staged via `verifyTeeCACert`.
  /// @param _cert DER-encoded leaf certificate, as embedded in the attestation.
  /// @param _parentCertHash `keccak256` of the last cabundle entry, the certificate that issued the leaf.
  /// @return certHash `keccak256` of `_cert`, to pass to `verifyTeeAttestationSig`.
  function verifyTeeClientCert(bytes calldata _cert, bytes32 _parentCertHash) external returns (bytes32 certHash);

  /// @notice Hash the attestation body and cache the result. First half of the attestation signature check.
  /// @param _attestationTbs COSE-Sign1 to-be-signed bytes of the attestation document.
  /// @return attestationTbsKeccak Key the staged hash is stored under; pass it to `verifyTeeAttestationSig`.
  function verifyTeeAttestationHash(bytes calldata _attestationTbs) external returns (bytes32 attestationTbsKeccak);

  /// @notice Verify the attestation signature against the staged hash. Second half of the check.
  /// @dev Needs `verifyTeeAttestationHash` to have run for this attestation and `verifyTeeClientCert` for its leaf.
  /// @param _attestationTbsKeccak Value returned by `verifyTeeAttestationHash`.
  /// @param _signature COSE-Sign1 signature over the attestation body.
  /// @param _leafCertHash Value returned by `verifyTeeClientCert`.
  function verifyTeeAttestationSig(bytes32 _attestationTbsKeccak, bytes calldata _signature, bytes32 _leafCertHash)
    external;

  /**
   * @notice Register a TEE by presenting a Nitro attestation for an approved image. Permissionless.
   * @dev The attestation's `user_data` must equal
   *      `sha256(domain || teePubKeyX || teePubKeyY || encPubKeyX || encPubKeyY)`, which is what binds the keys to
   *      the measured enclave. Deployment details (portal address, chain id, L2 portal, rollup version) are not in
   *      `user_data` because they are compiled into the enclave image and so already covered by PCR0.
   *
   *      The registered identity is `keccak256(teePubKeyX || teePubKeyY)` truncated to an address; the caller does
   *      not supply it. `_encPubKeyX/Y` are the affine coordinates of the enclave's P-256 HPKE key, which clients
   *      reassemble into the 65-byte SEC1 form `0x04 || X || Y` before sealing to it.
   * @param _attestationTbs COSE-Sign1 to-be-signed bytes of the attestation document.
   * @param _signature COSE-Sign1 signature over `_attestationTbs`.
   * @param _teePubKeyX X coordinate of the enclave's secp256k1 signing key.
   * @param _teePubKeyY Y coordinate of the enclave's secp256k1 signing key.
   * @param _encPubKeyX X coordinate of the enclave's P-256 HPKE key.
   * @param _encPubKeyY Y coordinate of the enclave's P-256 HPKE key.
   * @return key Inbox message key of the L2 message mirroring the registration.
   * @return index Leaf index of that message.
   */
  function registerTee(
    bytes calldata _attestationTbs,
    bytes calldata _signature,
    bytes32 _teePubKeyX,
    bytes32 _teePubKeyY,
    bytes32 _encPubKeyX,
    bytes32 _encPubKeyY
  ) external returns (bytes32 key, uint256 index);

  /// @notice Pair the portal with its L2 counterpart. Owner only, once.
  /// @param _l2Portal Address of the L2 portal contract.
  function initialize(bytes32 _l2Portal) external;

  /// @notice Stop deposits and withdrawals and record the outbox boundary reached at that point.
  /// @dev The owner may freeze at any time; anyone else only once the paired rollup is no longer the canonical one.
  ///      Freezing opens the refund routes and closes nothing that was already proven.
  function freeze() external;

  /// @notice Withdraw from Aztec: consume the L2->L1 message and pay the recipient.
  /// @dev Callable by anyone if `content.processorTip` is zero; a tipped withdrawal must go through the Pool.
  /// @param _args Message coordinates, the payout terms, and the TEE signature over them.
  function withdraw(WithdrawArgs calldata _args) external;

  /// @notice Refund notes that were still unspent when the portal froze.
  /// @param _args Payout terms, note nullifiers, the proof against the freeze archive, and the TEE signature.
  function refundFrozenNotes(RefundFrozenNotesArgs calldata _args) external;

  /// @notice Refund a deposit whose L1->L2 message reached L2 but was never spent before the freeze.
  /// @param _args Payout terms, the deposit's nullifier, the proof against the freeze archive, and the signature.
  function refundFrozenDeposit(RefundFrozenDepositArgs calldata _args) external;

  /// @notice Refund a deposit whose L1->L2 message reached the inbox but never made it into a proven L2 block.
  /// @param _args Payout terms, inbox membership data, the deposit's nullifier, the proof, and the signature.
  function refundUnprocessedDeposit(RefundUnprocessedDepositArgs calldata _args) external;

  /// @notice Whether `_tee` is registered and its signatures are accepted.
  /// @param _tee Address derived from the enclave's signing key.
  /// @return True if registered.
  function isTeeActive(address _tee) external view returns (bool);
}
