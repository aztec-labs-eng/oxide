// SPDX-License-Identifier: Apache-2.0
// Copyright 2025 Aztec Labs.
pragma solidity >=0.8.27;

interface ITEEPortal {
  /// @notice Tuple bound by every L2->L1 withdrawal: `(recipient, amount, processorTip, proverTip,
  ///         randomness)` is what the L2 bridge hashes into the outbox message content as
  ///         `sha256ToField(abi.encodeWithSignature("tippedWithdraw(address,uint256,uint256,uint256,uint256)", ...))`.
  struct WithdrawContent {
    address recipient;
    uint256 amount;
    uint256 processorTip;
    uint256 proverTip;
    uint256 randomness;
  }

  /// @notice Arguments for the `withdraw` operation.
  struct WithdrawArgs {
    WithdrawContent content;
    uint256 epochNumber;
    uint256 leafIndex;
    bytes32[] path;
    uint256 checkpointNumber;
    bytes32 withdrawalId;
    bytes teeSignature;
  }

  /// @notice Arguments for the `refundWithdrawal` operation.
  struct RefundWithdrawalArgs {
    WithdrawContent content;
    uint256 epochNumber;
    uint256 leafIndex;
    bytes32[] frozenPath;
    bytes32[] currentPath;
    bytes32 withdrawalId;
    bytes teeSignature;
  }

  /// @notice Arguments for the `refundFrozenNotes` operation.
  // TODO(processor-tip): add `uint256 processorTip;` when the field is added to the public function
  // signature and the noir-circuit public inputs. Keep field order in sync with `refundFrozenNotes`.
  struct RefundFrozenNotesArgs {
    address recipient;
    uint256 amount;
    bytes32[] nullifiers;
    bytes proof;
    bytes teeSignature;
  }

  /// @notice Arguments for the `refundFrozenDeposit` operation.
  // TODO(processor-tip): add `uint256 processorTip;` when the field is added to the public function
  // signature and the noir-circuit public inputs. Keep field order in sync with `refundFrozenDeposit`.
  struct RefundFrozenDepositArgs {
    address recipient;
    uint256 amount;
    bytes32 siloedNullifier;
    bytes proof;
    bytes teeSignature;
  }

  /// @notice Arguments for the `refundUnprocessedDeposit` operation.
  // TODO(processor-tip): add `uint256 processorTip;` when the field is added to the public function
  // signature and the noir-circuit public inputs. Keep field order in sync with `refundUnprocessedDeposit`.
  struct RefundUnprocessedDepositArgs {
    address recipient;
    uint256 amount;
    bytes32 siloedNullifier;
    bytes32 messageHash;
    uint256 messageLeafIndex;
    bytes32[] inboxSiblingPath;
    bytes proof;
    bytes teeSignature;
  }

  /// @notice Portal-confirmed processor reward context returned by `processWithdrawal`.
  struct ProcessorRewardContext {
    bytes4 operationSelector;
    uint256 epochNumber;
    uint256 checkpointNumber;
    uint256 messageLeafIndex;
    uint256 processorTip;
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
   *      Deployment context (portal address, chain id, L2 bridge, rollup version, etc.) is not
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

  function initialize(bytes32 _l2Bridge) external;

  function deposit(bytes32 _recipientHash, uint256 _amount) external returns (bytes32 key, uint256 index);

  function freeze() external;

  function withdraw(WithdrawArgs calldata _args) external;

  function refundWithdrawal(RefundWithdrawalArgs calldata _args) external;

  /**
   * @notice Pool-only entrypoint for finalizing a tipped withdrawal-shaped operation. The Portal
   *         validates the operation described by `_processData` and returns the processor reward
   *         context the Pool checks against the processor-supplied subsidy context.
   *         `_processData` is opaque at this interface — its layout is agreed between the Pool's
   *         processor caller and the specific Portal implementation.
   */
  function processWithdrawal(bytes calldata _processData) external returns (ProcessorRewardContext memory portalContext);

  /**
   * @notice Release `_amount` of escrowed underlying to `_to`. Restricted to the Pool — this is
   *         the rail processors / provers receive their accrued tips through.
   */
  function release(uint256 _amount, address _to) external;

  /**
   * @notice Refund directly from notes proven against a frozen archive.
   * @dev `_nullifiers` should be padded to `TEEPortal.FROZEN_NOTES_REFUND_NULLIFIER_COUNT`
   *      public input slots before proof verification.
   */
  function refundFrozenNotes(RefundFrozenNotesArgs calldata _args) external;

  /**
   * @notice Refund an L1 deposit whose L1->L2 message was never claimed on L2 before the portal froze.
   * @dev The Noir proof shows the deposit's message is in the inbox at the frozen archive but its
   *      claim nullifier is NOT in the L2 nullifier tree. `_siloedNullifier` is the value the L2
   *      contract's `consume_l1_to_l2_message` would have emitted; it's marked spent so the same
   *      deposit can't be refunded twice (reuses `$isRefundNullifierSpent` — same "funds have
   *      now escaped" semantic as `refundFrozenNotes`).
   */
  function refundFrozenDeposit(RefundFrozenDepositArgs calldata _args) external;

  /**
   * @notice Withdraw an L1 deposit whose L1->L2 message landed in the L1 inbox but was never absorbed into a proven L2
   * block before the rollup got frozen.
   */
  function refundUnprocessedDeposit(RefundUnprocessedDepositArgs calldata _args) external;

  function isTeeActive(address _tee) external view returns (bool);
}
