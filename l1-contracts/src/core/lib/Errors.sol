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

  // ── TEEPortal ──
  error TEEPortal__AlreadyInitialized();
  error TEEPortal__Uninitialized();
  error TEEPortal__ZeroL2Portal();
  error TEEPortal__ZeroRecipientHash();
  error TEEPortal__ZeroAmount();
  error TEEPortal__ZeroReleaseTarget();
  error TEEPortal__WithdrawalAlreadyClaimed();
  error TEEPortal__WithdrawalProverClaimAlreadyMade(bytes32 withdrawalId);
  error TEEPortal__UnregisteredTEE();
  error TEEPortal__AmountTooLarge();
  error TEEPortal__UnknownCheckpoint();
  error TEEPortal__UnprovenCheckpoint();
  error TEEPortal__FrozenPortal();
  error TEEPortal__NotFrozen();
  error TEEPortal__AlreadyFrozen();
  error TEEPortal__RollupStillCanonical();
  error TEEPortal__NotFreezeEpoch();
  error TEEPortal__EpochNotBeforeFreeze();
  error TEEPortal__FrozenPathLengthMismatch();
  error TEEPortal__EmptyFrozenNotesRefundNullifiers();
  error TEEPortal__TooManyFrozenNotesRefundNullifiers(uint256 count);
  error TEEPortal__ZeroRefundNullifier();
  error TEEPortal__RefundNullifierAlreadySpent(bytes32 nullifier);
  error TEEPortal__InvalidFrozenNotesRefundProof();
  error TEEPortal__InvalidFrozenDepositRefundProof();
  error TEEPortal__InvalidUnprocessedDepositRefundProof();
  error TEEPortal__NotPool();
  error TEEPortal__DirectCallTipped();
  error TEEPortal__PoolMustUseDispatch();
  error TEEPortal__UnsupportedOperation(bytes4 selector);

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

  // ── Decoder ──
  error Decoder__ProcessDataTooShort();
}
