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
    address executor;
    bytes32 userPayloadHash;
    uint256 amount;
    uint256 proverTip;
    uint256 randomness;
  }

  struct FinalizeArgs {
    WithdrawContent content;
    bytes userPayload;
    bytes relayerPayload;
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

  function UNDERLYING() external view returns (IERC20);

  function ROLLUP_VERSION() external view returns (uint256);

  function ROLLUP() external view returns (IRollup);

  function L2_PORTAL() external view returns (bytes32);

  function $frozen() external view returns (bool);

  function freeze() external;

  function finalize(FinalizeArgs calldata _args) external;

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

  function isTeeActive(address _tee) external view returns (bool);
}
