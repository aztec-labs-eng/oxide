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

  // ── PlainWithdrawalExecutor ──
  error PlainWithdrawalExecutor__InvalidPortal();
  error PlainWithdrawalExecutor__InvalidAsset();
  error PlainWithdrawalExecutor__UnauthorizedCaller(address caller);
  error PlainWithdrawalExecutor__WrongAsset(address asset);
  error PlainWithdrawalExecutor__InvalidUserPayloadLength(uint256 length);
  error PlainWithdrawalExecutor__InvalidRelayerPayloadLength(uint256 length);
  error PlainWithdrawalExecutor__ZeroRecipient();
  error PlainWithdrawalExecutor__TipExceedsAmount(uint256 tip, uint256 amount);
  error PlainWithdrawalExecutor__MissingTipRecipient();
  error PlainWithdrawalExecutor__InvalidSubsidyManager();
  error PlainWithdrawalExecutor__SubsidyManagerWrongPortal();
  error PlainWithdrawalExecutor__SubsidyManagerWrongExecutor();
  error PlainWithdrawalExecutor__SubsidyManagerWrongToken();

  // ── OxideAccount ──
  error OxideAccount__InvalidR1Key();
  error OxideAccount__AuthKeyIndexOutOfBounds();
  error OxideAccount__CannotRemoveLastKey();
  error OxideAccount__AuthKeyMismatch();
  error OxideAccount__NotClone();

  // ── OxideAccountFactory ──
  error OxideAccountFactory__InvalidBootstrapOwner();

  // ── DepositGateway ──
  error DepositGateway__InvalidPortal();
  error DepositGateway__MissingAccountRegistry();
  error DepositGateway__UnsupportedToken(address token);
  error DepositGateway__DepositBelowFee(uint256 amount, uint256 fee);
  error DepositGateway__MissingSubsidyManager();
  error DepositGateway__MissingDepositFeeStore();
  error DepositGateway__InvalidAdapter();
  error DepositGateway__InvalidAdapterToken();
  error DepositGateway__DirectTokenAdapter();
  error DepositGateway__WrongAdapterOutput();
  error DepositGateway__DuplicateAdapterToken();

  // ── Curve3PoolSwapAdapter ──
  error Curve3PoolSwapAdapter__InvalidToken();
  error Curve3PoolSwapAdapter__InvalidPool();
  error Curve3PoolSwapAdapter__InvalidIndex();
  error Curve3PoolSwapAdapter__CoinMismatch();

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
  error DepositSubsidyManager__UnauthorizedGateway();
  error DepositSubsidyManager__InvalidGateway();
  error DepositSubsidyManager__WrongPortal();
  error DepositSubsidyManager__WrongToken();
  error DepositSubsidyManager__FeedWithoutCode();
  error DepositSubsidyManager__ProfitExceedsMinFee(uint256 approximateMinProfit, uint256 minFee);

  // ── PlainWithdrawalSubsidyManager ──
  error PlainWithdrawalSubsidyManager__InvalidPortal();
  error PlainWithdrawalSubsidyManager__InvalidExecutor();
  error PlainWithdrawalSubsidyManager__FeedWithoutCode();
  error PlainWithdrawalSubsidyManager__WrongPortal();
  error PlainWithdrawalSubsidyManager__WrongToken();
  error PlainWithdrawalSubsidyManager__UnauthorizedExecutor();
  error PlainWithdrawalSubsidyManager__ZeroTipRecipient();

  // ── ProverSubsidyManager ──
  error ProverSubsidyManager__UnauthorizedPortal();
  error ProverSubsidyManager__WrongPortal();

  // ── FPCFunder ──
  error FPCFunder__ZeroBeneficiary();
  error FPCFunder__BalanceBelowMinimum(uint256 balance, uint256 minimum);
  error FPCFunder__NothingToDeposit();
}
