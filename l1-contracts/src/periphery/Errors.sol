// SPDX-License-Identifier: Apache-2.0
pragma solidity >=0.8.27;

/// @title Errors
/// @notice Every custom error the periphery contracts raise, named after the contract that raises it.
/// @dev `Resolver.OffchainLookup` is deliberately not here: it is the EIP-3668 standard error and has to keep its
///      exact name and selector, so it stays declared inline in `Resolver`.
library Errors {
  // ── OperationExecutor ──
  error OperationExecutor__InsufficientPayout(uint256 payout, uint256 minPayout);

  // ── OxideAccount ──
  /// @notice The key is not a point on the P-256 curve.
  error OxideAccount__InvalidR1Key();
  error OxideAccount__AuthKeyIndexOutOfBounds();
  error OxideAccount__CannotRemoveLastKey();
  /// @notice The key stored at the given index is not the one the caller named.
  error OxideAccount__AuthKeyMismatch();
  /// @notice Called on the bare implementation, which is not itself an account.
  error OxideAccount__NotClone();

  // ── OxideAccountFactory ──
  /// @notice The bootstrap address is zero.
  error OxideAccountFactory__InvalidBootstrapOwner();

  // ── Pool ──
  /// @notice The portal being registered claims the zero token.
  error Pool__InvalidToken();
  error Pool__InvalidProver();
  error Pool__PortalAlreadyRegisteredForToken();
  /// @notice The portal being registered points at a different Pool.
  error Pool__WrongRewardPool();
  error Pool__PortalNotRegistered();
  /// @notice No portal takes this token and the Pool cannot swap it into one that is taken.
  error Pool__NoPortalForToken(address token);
  error Pool__DepositBelowFee(uint256 amount, uint256 fee);
  error Pool__MissingNameRegistry();
  error Pool__MissingSubsidyManager();
  /// @notice The reward context the portal reported differs from the one the caller passed.
  error Pool__ContextMismatch();
  error Pool__CheckpointAlreadyProven(uint256 checkpointNumber, uint256 provenCheckpointNumber);
  /// @notice The capture was recorded without a matching `prepareFirstProver` earlier in the same transaction.
  error Pool__FirstProverNotPrepared(uint256 checkpointNumber, address prover);
  /// @notice The proven tip is not the captured checkpoint, so this transaction's proof did not advance it.
  error Pool__CheckpointNotJustProven(uint256 checkpointNumber, uint256 provenCheckpointNumber);
  error Pool__FirstProverAlreadyRecorded(uint256 checkpointNumber, address existingFirstProver);
  /// @notice The proof length is not the checkpoint's position within its epoch.
  error Pool__InvalidProofLengthForCheckpoint(uint256 checkpointNumber, uint256 proofLength);
  /// @notice The rollup has no record of this prover submitting a proof of that length in the epoch.
  error Pool__ProverDidNotSubmit(address prover, uint256 epochNumber, uint256 proofLength);

  // ── ProverClaimLib ──
  /// @notice The outbox holds no root for the epoch at the claimed proof length.
  error ProverClaim__UnprovenEpoch(uint256 epochNumber);
  /// @notice The inclusion path is shorter than the epoch tree it has to span.
  error ProverClaim__PathTooShort(uint256 pathLength, uint256 minimumPathLength);
  error ProverClaim__PathTooLong(uint256 pathLength);
  error ProverClaim__LeafIndexOutOfBounds(uint256 leafIndex, uint256 pathLength);
  /// @notice The checkpoint the claim derives as the epoch's first does not belong to that epoch.
  error ProverClaim__CheckpointEpochMismatch(uint256 checkpointNumber, uint256 epochNumber);
  /// @notice The checkpoint the claim derives as the epoch's first is not the first one in it.
  error ProverClaim__CheckpointNotEpochBoundary(uint256 checkpointNumber, uint256 epochNumber);
  /// @notice The claimed proof is too short to cover the checkpoint carrying the message.
  error ProverClaim__ProofLengthBelowMessageCheckpoint(uint256 proofLength, uint256 messageCheckpointPosition);
  /// @notice The claimed proof reaches beyond the epoch the message belongs to.
  error ProverClaim__ProofCheckpointNotInEpoch(uint256 proofCheckpointNumber, uint256 epochNumber);
  error ProverClaim__ClaimAlreadyTracked(address portal, uint256 epochNumber, uint256 leafId);
  /// @notice A different prover captured the earliest checkpoint covering this message.
  error ProverClaim__NotFirstProver(uint256 checkpointNumber, address firstProver);
  /// @notice No checkpoint covering this message has a captured first prover.
  error ProverClaim__NoFirstProverInRange(uint256 messageCheckpointNumber, uint256 proofCheckpointNumber);

  // ── RegistrationRouter ──
  error RegistrationRouter__ZeroAmount();
  error RegistrationRouter__ZeroNameRegistry();
  /// @notice No registration implementation is blessed for that pool.
  error RegistrationRouter__NoImplementationForPool(address pool);

  // ── SIPAFactory ──
  /// @dev Also raised when the implementation declares no intent.
  error SIPAFactory__ZeroImplementation();
  /// @notice The pool already has an implementation blessed for that intent.
  /// @dev `intent` is a `SIPABase.Intent`.
  error SIPAFactory__PoolIntentAlreadyPointed(address pool, uint8 intent, address implementation);

  // ── Resolver ──
  /// @notice The resolution asks for a record type other than `addr(bytes32)`.
  error Resolver__UnsupportedResolverFunction(bytes4 selector);
  /// @notice No deposit implementation is blessed for the operator's pool.
  error Resolver__NoImplementationForPool(address pool);
  error Resolver__MalformedResolveData();
  /// @notice The operator's pool serves a different rollup version than the user's record names.
  error Resolver__RollupVersionMismatch(uint256 resolverOperatorVersion, uint256 userVersion);
  error Resolver__InvalidProof();
  /// @notice The gateway's proof is for a day other than today.
  error Resolver__StaleProof(uint32 proofDay, uint32 currentDay);
  /// @notice The proof was made against different user metadata than the registry holds.
  error Resolver__UserRecordMismatch();
  /// @notice The proof was made against a different operator key than the registry holds.
  error Resolver__ResolverOperatorRecordMismatch();
  /// @notice The address the gateway returned is not the one this contract derives.
  error Resolver__SIPAMismatch(address expected, address actual);
  /// @notice The name has no owner.
  error Resolver__UserNotFound();

  // ── NameRegistry ──
  error NameRegistry__EmptyNameHash();
  error NameRegistry__ZeroOwner();
  error NameRegistry__NameAlreadyRegistered();
  error NameRegistry__OwnerAlreadyHasName();
  /// @notice The owner holds no name.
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
  /// @notice The caller is neither the user nor the registration controller.
  error AccountMetadataRegistry__Unauthorized(address caller, address user);
  error AccountMetadataRegistry__UserRecordNotFound(address user);
  error AccountMetadataRegistry__ResolverOperatorNotFound(address resolverOperator);
  /// @notice The key is not a nonzero point on secp256k1.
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
  /// @notice The consent was not signed by the key the account being registered belongs to.
  error RegistrationController__InvalidConsent(address recovered, address owner);
  error RegistrationController__ZeroBeneficiary();
  error RegistrationController__NotDomainOwner();
  /// @notice The caller is not a SIPA the factory knows to carry the registration intent.
  error RegistrationController__CallerNotSIPA(address caller);
  /// @notice The revealed registration data does not hash to the SIPA's committed intent.
  error RegistrationController__RegistrationDataMismatch();
  error RegistrationController__FeeTokenMismatch(address token, address feeToken);
  /// @notice The deposit does not cover the minimum plus the fee.
  error RegistrationController__BalanceBelowFloor(uint256 balance, uint256 required);
  error RegistrationController__FeeMismatch(uint256 fee, uint256 expected);
  /// @notice The fee asked is below the relayer's own cut, which comes out of it.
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
  /// @notice The deposit pool now serves a different rollup version than the SIPA was derived for.
  error SIPA__RollupVersionMismatch();
  error SIPA__ZeroDepositPool();
  error SIPA__ZeroDepositFee();
  error SIPA__NonceAlreadyUsed();
  /// @notice The recovery was not signed by the SIPA's recovery address.
  error SIPA__InvalidSignature();
  error SIPA__EthTransferFailed();
  /// @notice Called on the bare implementation, which never holds funds.
  error SIPA__NotClone();
  error SIPA__AlreadySwept();
  /// @notice The revealed intent data does not hash to the SIPA's committed intent.
  error SIPA__IntentDataMismatch();
  /// @notice The routed fee is below the relayer's cut, which is paid out of it.
  error SIPA__FeeBelowDepositFee(uint256 fee, uint256 depositFee);

  // ── DepositSubsidyManager ──
  /// @notice The address is not a SIPA of an implementation the factory blessed.
  error DepositSubsidyManager__NotASIPA(address sipa);
  error DepositSubsidyManager__SIPABoundToAnotherPool(address sipa);
  error DepositSubsidyManager__FeedWithoutCode();
  /// @notice The configured profit sits above the fee floor, which would let a self-funded sweep net the gap.
  error DepositSubsidyManager__ProfitAboveFeeFloor(uint128 approximateMinProfit, uint128 minFee);

  // ── WithdrawalSubsidyManager ──
  /// @notice The caller is not the Pool.
  error WithdrawalSubsidyManager__UnauthorizedPool();
  error WithdrawalSubsidyManager__WrongPortal();
  error WithdrawalSubsidyManager__WrongToken();
  error WithdrawalSubsidyManager__FeedWithoutCode();

  // ── FPCFunder ──
  error FPCFunder__ZeroBeneficiary();
  error FPCFunder__BalanceBelowMinimum(uint256 balance, uint256 minimum);
  /// @notice The swap produced no fee asset to deposit.
  error FPCFunder__NothingToDeposit();
  error FPCFunder__FeedWithoutCode();

  // ── EthUsdMinOutLib ──
  /// @notice The feed answered zero or negative.
  error EthUsdMinOut__InvalidPrice(int256 answer);
  error EthUsdMinOut__StalePrice(uint256 updatedAt);
}
