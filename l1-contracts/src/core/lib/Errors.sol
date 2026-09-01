// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/**
 * @title Errors
 * @notice Custom errors for the core contracts, prefixed by the contract that raises them.
 */
library Errors {
  // ── Caps ──
  error Caps__TxLimitSurpassed();
  error Caps__GlobalLimitSurpassed();

  // ── OxidePortal ──
  error OxidePortal__AlreadyInitialized();
  error OxidePortal__Uninitialized();
  error OxidePortal__ZeroL2Portal();
  error OxidePortal__ZeroRecipientCommitment();
  error OxidePortal__AmountNotAboveFpcFundingCut();
  error OxidePortal__ZeroReleaseTarget();
  error OxidePortal__WithdrawalAlreadyClaimed();
  error OxidePortal__WithdrawalProverClaimAlreadyMade(bytes32 withdrawalId);
  error OxidePortal__UnregisteredTEE();
  error OxidePortal__AmountTooLarge();
  error OxidePortal__UnknownCheckpoint();
  error OxidePortal__UnprovenCheckpoint();
  error OxidePortal__FrozenPortal();
  error OxidePortal__NotFrozen();
  error OxidePortal__AlreadyFrozen();
  error OxidePortal__RollupStillCanonical();
  error OxidePortal__CheckpointPastFreeze();
  error OxidePortal__EpochPastFreeze();
  error OxidePortal__ProofDepthPastFreeze();
  error OxidePortal__EmptyFrozenNotesRefundNullifiers();
  error OxidePortal__TooManyFrozenNotesRefundNullifiers(uint256 count);
  error OxidePortal__ZeroRefundNullifier();
  error OxidePortal__RefundNullifierAlreadySpent(bytes32 nullifier);
  error OxidePortal__InvalidFrozenNotesRefundProof();
  error OxidePortal__InvalidFrozenDepositRefundProof();
  error OxidePortal__InvalidUnprocessedDepositRefundProof();
  error OxidePortal__NotPool();
  error OxidePortal__DirectCallTipped();
  error OxidePortal__PoolMustUseDispatch();
  error OxidePortal__UnsupportedOperation(bytes4 selector);

  // ── TEERegistrationLib ──
  error TEERegistration__ZeroTEE();
  error TEERegistration__OffCurveTEEPubKey();
  error TEERegistration__AlreadyRegistered();
  error TEERegistration__ZeroTEEPcr0Hash();
  error TEERegistration__DebugModeTEEPcr0Hash();
  error TEERegistration__MissingTEEPcr0();
  error TEERegistration__UnapprovedTEEPcr0(bytes32 pcr0Hash);
  error TEERegistration__StaleTEEAttestation();
  error TEERegistration__InvalidTEERegistrationUserData();

  // ── TeeRegistry ──
  error TeeRegistry__ZeroL2Mirror();
  error TeeRegistry__ZeroCertManager();
  error TeeRegistry__ZeroNitroValidator();
  error TeeRegistry__ZeroInbox();
  error TeeRegistry__CertManagerMismatch();

  // ── Decoder ──
  error Decoder__ProcessDataTooShort();
}
