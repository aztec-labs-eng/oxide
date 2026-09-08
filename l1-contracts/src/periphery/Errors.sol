// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/**
 * @title Errors
 * @notice Custom errors for the periphery contracts, prefixed by the contract that raises them.
 * @dev `Resolver.OffchainLookup` is intentionally absent: it is the EIP-3668 standard error and must keep its
 *      exact name and selector, so it stays declared inline in `Resolver`.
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
  error Pool__MissingNameRegistry();
  error Pool__MissingSubsidyManager();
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
  error RegistrationRouter__ZeroNameRegistry();
  error RegistrationRouter__NoImplementationForPool(address pool);

  // ── SIPAFactory ──
  error SIPAFactory__ZeroImplementation();
  /// @dev `intent` is a `SIPABase.Intent`.
  error SIPAFactory__PoolIntentAlreadyPointed(address pool, uint8 intent, address implementation);

  // ── Resolver ──
  error Resolver__UnsupportedResolverFunction(bytes4 selector);
  error Resolver__NoImplementationForPool(address pool);
  error Resolver__MalformedResolveData();
  error Resolver__RollupVersionMismatch(uint256 resolverOperatorVersion, uint256 userVersion);
  error Resolver__InvalidProof();
  error Resolver__StaleProof(uint32 proofDay, uint32 currentDay);
  error Resolver__UserRecordMismatch();
  error Resolver__ResolverOperatorRecordMismatch();
  error Resolver__SIPAMismatch(address expected, address actual);
  error Resolver__UserNotFound();

  // ── NameRegistry ──
  error NameRegistry__EmptyNameHash();
  error NameRegistry__ZeroOwner();
  error NameRegistry__NameAlreadyRegistered();
  error NameRegistry__OwnerAlreadyHasName();
  error NameRegistry__NameNotFound();
  error NameRegistry__DomainAuthExpired();
  error NameRegistry__DomainNonceAlreadyUsed();
  error NameRegistry__InvalidDomainSignature();
  error NameRegistry__CallerNotRegistrationController(address caller);
  error NameRegistry__ZeroRegistrationController();
  error NameRegistry__ZeroResolver();
  error NameRegistry__ZeroAccountMetadataRegistry();

  // ── AccountMetadataRegistry ──
  error AccountMetadataRegistry__ZeroNameRegistry();
  error AccountMetadataRegistry__Unauthorized(address caller, address user);
  error AccountMetadataRegistry__UserRecordNotFound(address user);
  error AccountMetadataRegistry__ResolverOperatorNotFound(address resolverOperator);
  error AccountMetadataRegistry__InvalidPublicKey();
  error AccountMetadataRegistry__EmptyResolverOperatorURL();
  error AccountMetadataRegistry__EmptyOxidePortal();
  error AccountMetadataRegistry__EmptyResolverOperatorL2Address();

  // ── RegistrationController ──
  error RegistrationController__ZeroNameRegistry();
  error RegistrationController__ZeroSIPAFactory();
  error RegistrationController__ZeroAccountFactory();
  error RegistrationController__ZeroFeeToken();
  error RegistrationController__ZeroNamePortal();
  error RegistrationController__InvalidConsent(address recovered, address owner);
  error RegistrationController__ZeroBeneficiary();
  error RegistrationController__NotDomainOwner();
  error RegistrationController__CallerNotSIPA(address caller);
  error RegistrationController__RegistrationDataMismatch();
  error RegistrationController__FeeTokenMismatch(address token, address feeToken);
  error RegistrationController__BalanceBelowFloor(uint256 balance, uint256 required);
  error RegistrationController__FeeMismatch(uint256 fee, uint256 expected);
  error RegistrationController__FeeBelowRelayerFee(uint256 fee, uint256 relayerFee);
  error RegistrationController__BeneficiaryNotAllowlisted(address beneficiary);
  error RegistrationController__TermsExpired();
  error RegistrationController__TermsNonceAlreadyUsed();
  error RegistrationController__InvalidTermsSignature();

  // ── NamePortal ──
  error NamePortal__ZeroNameRegistry();
  error NamePortal__ZeroAztecRegistry();
  error NamePortal__ZeroRecipient();
  error NamePortal__NameNotFound(address user);

  // ── SIPA ──
  error SIPA__EmptyBalance();
  error SIPA__RollupVersionMismatch();
  error SIPA__ZeroDepositPool();
  error SIPA__ZeroDepositFee();
  error SIPA__NonceAlreadyUsed();
  error SIPA__InvalidSignature();
  error SIPA__EthTransferFailed();
  error SIPA__NotClone();
  error SIPA__AlreadySwept();
  error SIPA__IntentDataMismatch();
  error SIPA__FeeBelowDepositFee(uint256 fee, uint256 depositFee);

  // ── DepositSubsidyManager ──
  error DepositSubsidyManager__NotASIPA(address sipa);
  error DepositSubsidyManager__SIPABoundToAnotherPool(address sipa);
  error DepositSubsidyManager__FeedWithoutCode();
  error DepositSubsidyManager__ProfitAboveFeeFloor(uint128 approximateMinProfit, uint128 minFee);

  // ── WithdrawalSubsidyManager ──
  error WithdrawalSubsidyManager__UnauthorizedPool();
  error WithdrawalSubsidyManager__WrongPortal();
  error WithdrawalSubsidyManager__WrongToken();
  error WithdrawalSubsidyManager__FeedWithoutCode();

  // ── FPCFunder ──
  error FPCFunder__ZeroBeneficiary();
  error FPCFunder__BalanceBelowMinimum(uint256 balance, uint256 minimum);
  error FPCFunder__AlreadyFundedThisBlock();
  error FPCFunder__NothingToDeposit();
  error FPCFunder__FeedWithoutCode();

  // ── EthUsdMinOutLib ──
  error EthUsdMinOut__InvalidPrice(int256 answer);
  error EthUsdMinOut__StalePrice(uint256 updatedAt);
}
