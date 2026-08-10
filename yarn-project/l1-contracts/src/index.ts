export {
  CertManagerAbi,
  CertManagerBytecode,
  FrozenNotesRefundVerifierAbi,
  FrozenNotesRefundVerifierBytecode,
  FrozenDepositRefundVerifierAbi,
  FrozenDepositRefundVerifierBytecode,
  UnprocessedDepositRefundVerifierAbi,
  UnprocessedDepositRefundVerifierBytecode,
  MockCertManagerAbi,
  MockCertManagerBytecode,
  MockNitroValidatorAbi,
  MockNitroValidatorBytecode,
  TestERC20Abi,
  TestERC20Bytecode,
  NitroValidatorAbi,
  NitroValidatorBytecode,
  PoolAbi,
  PoolBytecode,
  FirstProverProofSubmitterAbi,
  FirstProverProofSubmitterBytecode,
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
  DepositSubsidyManagerAbi,
  DepositSubsidyManagerBytecode,
  IDepositSubsidyManagerAbi,
  WithdrawalSubsidyManagerAbi,
  WithdrawalSubsidyManagerBytecode,
  OxidePortalAbi,
  OxidePortalBytecode,
  TestCertManagerAbi,
  TestCertManagerBytecode,
} from './artifacts.js';
export {
  type PortalRefundVerifiers,
  type DeployOxidePortalArgs,
  deployFrozenNotesRefundVerifier,
  deployFrozenDepositRefundVerifier,
  deployUnprocessedDepositRefundVerifier,
  deployDepositFeeStore,
  deployNitroValidator,
  deployPool,
  deployFirstProverProofSubmitter,
  deployDepositSubsidyManager,
  deployWithdrawalSubsidyManager,
  deployOxidePortal,
} from './deploy/index.js';
export { OxidePortalEventsAbi } from './events.js';
export {
  type DepositEvent,
  type TEEAddedEvent,
  type TEEBinding,
  type TEEKeys,
  OxidePortalContract,
} from './oxide_portal.js';
export { type ProcessWithdrawalRequest, type ProverClaim, type RewardContext, PoolContract } from './pool.js';
export { DepositSubsidyManagerContract } from './deposit_subsidy_manager.js';
export { WithdrawalSubsidyManagerContract } from './withdrawal_subsidy_manager.js';
export { FPCFunderContract } from './fpc_funder.js';
export type { FpcFunderPathKey, FpcFunderSwapArgs } from './fpc_funder.js';

// Periphery: name registry + stealth-deposit resolver.
export {
  EntryPointAbi,
  EntryPointBytecode,
  OxidePaymasterAbi,
  OxidePaymasterBytecode,
  MockDepositPoolAbi,
  MockDepositPoolBytecode,
  MockVerifierAbi,
  MockVerifierBytecode,
  MockV3AggregatorAbi,
  MockV3AggregatorBytecode,
  OxideAccountAbi,
  OxideAccountFactoryAbi,
  OxideAccountFactoryBytecode,
  AccountRegistryAbi,
  AccountRegistryBytecode,
  AccountRegistryLinkReferences,
  ResolverVerifierAbi,
  ResolverVerifierBytecode,
  ResolverVerifierLinkReferences,
  SIPAAbi,
  SIPABytecode,
  SIPAFactoryAbi,
  SIPAFactoryBytecode,
  OperationExecutorAbi,
  OperationExecutorBytecode,
  MockOperationAbi,
  MockOperationBytecode,
  ZKTranscriptLibAbi,
  ZKTranscriptLibBytecode,
} from './artifacts.js';
export {
  deployContract,
  deployEntryPoint,
  deployOxidePaymaster,
  deployMockDepositPool,
  deployOxideAccountFactory,
  deployAccountRegistryAndSIPAFactory,
  deployResolverVerifierAndZkTranscriptLib,
  deployZKTranscriptLib,
  deployOperationExecutor,
  linkBytecode,
} from './deploy/index.js';
export type { LinkLibraries, LinkReferences } from './deploy/index.js';
export {
  buildNameClaimTypedData,
  callResolve,
  encodeDeploySIPAContract,
  encodeResolve,
  encodeUpdateUserL2Address,
  encodeUpdateUserNameHash,
  encodeUpdateUserPublicKey,
  encodeUpdateUserResolver,
  encodeUserSignup,
  getUser,
  predictSIPA,
  readDomainOwner,
  readResolver,
  readUserAddress,
  resolverSignup,
  resolveName,
  resolveWithProof,
  transferDomainOwnership,
  updateResolverDepositPool,
  updateResolverL2Address,
  updateResolverUrl,
  userSignup,
} from './account_registry.js';
export type {
  DomainAuthArg,
  K1PointArg,
  NameClaimTypedData,
  NameClaimTypedDataArgs,
  ResolverSignupArg,
  SipaDeployArgs,
  UserArg,
} from './account_registry.js';
// ERC-4337 account: a user's stable identity, deployed by a CREATE2 factory.
export {
  type AuthKeyEntry,
  type Call,
  type R1PublicKeyArg,
  type WebAuthnAuthArg,
  predictAccountAddress,
  predictAccountAddressLocally,
  DUMMY_K1_SIGNATURE,
  deployAccount,
  dummyR1Signature,
  encodeAccountInitCode,
  encodeAddAuthKey,
  encodeExecuteBatch,
  encodeR1UserOpSignature,
  encodeSetData,
  getAccountData,
  getAuthKeys,
  getBootstrapOwner,
  signK1UserOpHash,
} from './account.js';
export { addressSchema, bytes32Schema, hexSchema, uintSchema } from './zod.js';
// ERC-4337 EntryPoint: UserOp construction + submission.
export {
  type PackedUserOperation,
  type UserOpGas,
  type UserOpJson,
  buildUserOp,
  getAccountNonce,
  getUserOpHash,
  handleOps,
  packU128LimbsToBytes32,
  packedUserOperationSchema,
  userOpToJson,
} from './entrypoint.js';
export {
  type ContractWriteResult,
  type ReceiptClient,
  type WriteOptions,
  maybeWaitForReceipt,
} from './write_receipt.js';
// Paymaster: signature-gated sponsorship.
export {
  encodeOxidePaymasterData,
  fundPaymaster,
  getPaymasterDeposit,
  getPaymasterHash,
  packPaymasterAndData,
} from './paymaster.js';
export { encodeSweep, getSipaSweeps, readSipaSwept } from './sipa.js';
export type { SweepArgs, SweepEvent } from './sipa.js';
export {
  MAINNET_BOLD,
  MAINNET_CHAIN_ID,
  MAINNET_DEPOSIT_TOKENS,
  MAINNET_USDC,
  MAINNET_USDT,
  depositTokensFor,
} from './deposit_tokens.js';
