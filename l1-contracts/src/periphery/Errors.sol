// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/**
 * @title Errors
 * @notice Custom errors for the periphery contracts, prefixed by the contract that raises them.
 * @dev `ResolverRouter.OffchainLookup` is intentionally absent. EIP-3668 fixes its name and selector.
 */
library Errors {
  // ── OperationExecutor ──
  error OperationExecutor__InsufficientPayout(uint256 payout, uint256 minPayout);

  // ── OxideAccount ──
  error OxideAccount__InvalidR1Key();
  error OxideAccount__AuthKeyIndexOutOfBounds();
  error OxideAccount__CannotRemoveLastKey();
  error OxideAccount__AuthKeyMismatch();
  error OxideAccount__NotClone();

  // ── OxideAccountFactory ──
  error OxideAccountFactory__InvalidBootstrapOwner();

  // ── Pool ──
  error Pool__InvalidToken();
  error Pool__InvalidProver();
  error Pool__PortalAlreadyRegisteredForToken();
  error Pool__WrongRewardPool();
  error Pool__PortalNotRegistered();
  error Pool__NoPortalForToken(address token);
  error Pool__DepositBelowFee(uint256 amount, uint256 fee);
  error Pool__CallerNotSIPA(address caller);
  error Pool__MissingAccountRegistry();
  error Pool__MissingSubsidyManager();
  error Pool__MissingDepositFeeStore();
  error Pool__ContextMismatch();
  error Pool__CheckpointAlreadyProven(uint256 checkpointNumber, uint256 provenCheckpointNumber);
  error Pool__FirstProverNotPrepared(uint256 checkpointNumber, address prover);
  error Pool__CheckpointNotJustProven(uint256 checkpointNumber, uint256 provenCheckpointNumber);
  error Pool__FirstProverAlreadyRecorded(uint256 checkpointNumber, address existingFirstProver);
  error Pool__InvalidProofLengthForCheckpoint(uint256 checkpointNumber, uint256 proofLength);
  error Pool__ProverDidNotSubmit(address prover, uint256 epochNumber, uint256 proofLength);

  // ── ProverClaimLib ──
  error ProverClaim__UnprovenEpoch(uint256 epochNumber);
  error ProverClaim__PathTooShort(uint256 pathLength, uint256 minimumPathLength);
  error ProverClaim__PathTooLong(uint256 pathLength);
  error ProverClaim__LeafIndexOutOfBounds(uint256 leafIndex, uint256 pathLength);
  error ProverClaim__CheckpointEpochMismatch(uint256 checkpointNumber, uint256 epochNumber);
  error ProverClaim__CheckpointNotEpochBoundary(uint256 checkpointNumber, uint256 epochNumber);
  error ProverClaim__ProofLengthBelowMessageCheckpoint(uint256 proofLength, uint256 messageCheckpointPosition);
  error ProverClaim__ProofCheckpointNotInEpoch(uint256 proofCheckpointNumber, uint256 epochNumber);
  error ProverClaim__ClaimAlreadyTracked(address portal, uint256 epochNumber, uint256 leafId);
  error ProverClaim__NotFirstProver(uint256 checkpointNumber, address firstProver);
  error ProverClaim__NoFirstProverInRange(uint256 messageCheckpointNumber, uint256 proofCheckpointNumber);

  // ── RegistrationRouter ──
  error RegistrationRouter__ZeroAmount();

  // ── Resolver ──
  error Resolver__UnsupportedResolverFunction(bytes4 selector);
  error Resolver__MalformedResolveData();
  error Resolver__RollupVersionMismatch(uint256 resolverOperatorVersion, uint256 userVersion);
  error Resolver__InvalidProof();
  error Resolver__StaleProof(uint32 proofDay, uint32 currentDay);
  error Resolver__UserRecordMismatch();
  error Resolver__ResolverOperatorRecordMismatch();
  error Resolver__SIPAMismatch(address expected, address actual);
  error Resolver__UserNotFound();
  error Resolver__ResolverOperatorNotFound(address resolverOperator);
  error Resolver__QueryContextMismatch();
  error Resolver__NameHashMismatch();
  error Resolver__InvalidPublicInputsLength();

  // ── ResolverRouter ──
  error ResolverRouter__ZeroRegistry();
  error ResolverRouter__ProfileNotFound(bytes32 profileId);
  error ResolverRouter__ProfileDisabled(bytes32 profileId);
  error ResolverRouter__ProfileModuleCodeHashMismatch();
  error ResolverRouter__ProfileCallFailed();
  error ResolverRouter__UserProfileNotFound(address user, bytes32 profileId);
  error ResolverRouter__StaleSnapshot();

  // ── ResolutionProfile ──
  error ResolutionProfile__ZeroSIPAFactory();
  error ResolutionProfile__ZeroVerifier();
  error ResolutionProfile__NonCanonicalRecord();
  error ResolutionProfile__InvalidPublicKey();
  error ResolutionProfile__EmptyUserL2Address();
  error ResolutionProfile__ZeroResolverOperator();
  error ResolutionProfile__EmptyOperatorURL();
  error ResolutionProfile__EmptyOxidePortal();
  error ResolutionProfile__EmptyDepositFeeStore();
  error ResolutionProfile__EmptyOperatorL2Address();

  // ── AccountRegistry ──
  error AccountRegistry__InvalidPublicKey();
  error AccountRegistry__EmptyNameHash();
  error AccountRegistry__UserAlreadyExists();
  error AccountRegistry__NameHashAlreadyRegistered();
  error AccountRegistry__EmptyResolverOperatorURL();
  error AccountRegistry__EmptyOxidePortal();
  error AccountRegistry__EmptyDepositFeeStore();
  error AccountRegistry__EmptyResolverOperatorL2Address();
  error AccountRegistry__UserNotFound();
  error AccountRegistry__DomainAuthExpired();
  error AccountRegistry__DomainNonceAlreadyUsed();
  error AccountRegistry__InvalidDomainSignature();
  error AccountRegistry__CallerNotRegistrationController(address caller);
  error AccountRegistry__ZeroRegistrationController();
  error AccountRegistry__ZeroResolver();
  error AccountRegistry__ZeroDomainOwner();
  error AccountRegistry__ZeroResolverRouter();
  error AccountRegistry__ZeroProfileId();
  error AccountRegistry__ZeroProfileModule();
  error AccountRegistry__ProfileAlreadyRegistered(bytes32 profileId);
  error AccountRegistry__ProfileNotFound(bytes32 profileId);
  error AccountRegistry__ProfileResolutionDisabled(bytes32 profileId);
  error AccountRegistry__ProfileModuleHasNoCode(address module);
  error AccountRegistry__ProfileModuleCodeHashMismatch();
  error AccountRegistry__ProfileIdMismatch();
  error AccountRegistry__InvalidProfileRecordLimit();
  error AccountRegistry__InvalidProfileGasLimit();
  error AccountRegistry__ProfileRecordTooLarge();
  error AccountRegistry__InvalidUserProfileRecord();
  error AccountRegistry__InvalidOperatorProfileRecord();
  error AccountRegistry__ProfileCallFailed();
  error AccountRegistry__ProfileRevisionOverflow();
  error AccountRegistry__UserProfileNotFound(address user, bytes32 profileId);
  error AccountRegistry__OperatorProfileNotFound(address operator, bytes32 profileId);
  error AccountRegistry__ZeroUser();
  error AccountRegistry__ZeroResolverOperator();
  error AccountRegistry__ZeroSIPAImplementation();
  error AccountRegistry__ZeroSIPAFactory();
  error AccountRegistry__SIPAImplementationHasNoCode(address implementation);
  error AccountRegistry__SIPAFactoryHasNoCode(address factory);
  error AccountRegistry__SIPAImplementationAlreadyRegistered(address implementation);
  error AccountRegistry__SIPAImplementationNotRegistered(address implementation);

  // ── RegistrationController ──
  error RegistrationController__ZeroRegistry();
  error RegistrationController__ZeroSIPAFactory();
  error RegistrationController__ZeroAccountFactory();
  error RegistrationController__ZeroFeeToken();
  error RegistrationController__InvalidConsent(address recovered, address owner);
  error RegistrationController__ZeroBeneficiary();
  error RegistrationController__NotDomainOwner();
  error RegistrationController__CallerNotSIPA(address caller);
  error RegistrationController__RegistrationDataMismatch();
  error RegistrationController__FeeTokenMismatch(address token, address feeToken);
  error RegistrationController__BalanceBelowFloor(uint256 balance, uint256 required);
  error RegistrationController__BeneficiaryNotAllowlisted(uint256 beneficiaryId);
  error RegistrationController__TermsExpired();
  error RegistrationController__TermsNonceAlreadyUsed();
  error RegistrationController__InvalidTermsSignature();

  // ── SIPA ──
  error SIPA__EmptyBalance();
  error SIPA__RollupVersionMismatch();
  error SIPA__NonceAlreadyUsed();
  error SIPA__InvalidSignature();
  error SIPA__EthTransferFailed();
  error SIPA__NotClone();
  error SIPA__AlreadySwept();
  error SIPA__IntentDataMismatch();

  // ── DepositSubsidyManager ──
  error DepositSubsidyManager__UnauthorizedPool();
  error DepositSubsidyManager__WrongPortal();
  error DepositSubsidyManager__WrongToken();
  error DepositSubsidyManager__FeedWithoutCode();

  // ── WithdrawalSubsidyManager ──
  error WithdrawalSubsidyManager__UnauthorizedPool();
  error WithdrawalSubsidyManager__WrongPortal();
  error WithdrawalSubsidyManager__WrongToken();
  error WithdrawalSubsidyManager__FeedWithoutCode();

  // ── FPCFunder ──
  error FPCFunder__ZeroBeneficiary();
  error FPCFunder__BalanceBelowMinimum(uint256 balance, uint256 minimum);
  error FPCFunder__NothingToDeposit();
}
