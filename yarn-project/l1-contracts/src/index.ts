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
  OxideTestERC20Abi,
  OxideTestERC20Bytecode,
  NitroValidatorAbi,
  NitroValidatorBytecode,
  PoolAbi,
  PoolBytecode,
  FirstProverProofSubmitterAbi,
  FirstProverProofSubmitterBytecode,
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
  CappedTipMatchSubsidyManagerAbi,
  CappedTipMatchSubsidyManagerBytecode,
  ISubsidyManagerAbi,
  OxidePortalFixedProfitSubsidyManagerAbi,
  OxidePortalFixedProfitSubsidyManagerBytecode,
  OxidePortalAbi,
  OxidePortalBytecode,
  TestCertManagerAbi,
  TestCertManagerBytecode,
} from './artifacts.js';
export {
  type AztecWiring,
  type DeployOxidePortalArgs,
  deployFrozenNotesRefundVerifier,
  deployFrozenDepositRefundVerifier,
  deployUnprocessedDepositRefundVerifier,
  deployDepositFeeStore,
  deployNitroValidator,
  deployPool,
  deployFirstProverProofSubmitter,
  deployCappedTipMatchSubsidyManager,
  deployOxidePortalFixedProfitSubsidyManager,
  deployOxidePortal,
} from './deploy/index.js';
export { OxidePortalEventsAbi } from './events.js';
export {
  type ContractWriteResult,
  type DepositEvent,
  type TEEAddedEvent,
  type TEEBinding,
  type TEEKeys,
  type WriteOptions,
  OxidePortalContract,
} from './oxide_portal.js';
export {
  type ProcessWithdrawalRequest,
  type ProverClaim,
  type RewardContext,
  type RewardFloors,
  PoolContract,
} from './pool.js';
export { SubsidyManagerContract } from './subsidy_manager.js';
export {
  OxidePortalFixedProfitSubsidyManagerContract,
  type FixedProfitOperationConfig,
} from './oxide_portal_fixed_profit_subsidy_manager.js';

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
  OxideAccountAbi,
  OxideAccountFactoryAbi,
  OxideAccountFactoryBytecode,
  RegistryAbi,
  RegistryBytecode,
  RegistryLinkReferences,
  ResolverVerifierAbi,
  ResolverVerifierBytecode,
  ResolverVerifierLinkReferences,
  SIPAAbi,
  SIPABytecode,
  SIPAFactoryAbi,
  SIPAFactoryBytecode,
  ZKTranscriptLibAbi,
  ZKTranscriptLibBytecode,
} from './artifacts.js';
export {
  deployContract,
  deployEntryPoint,
  deployOxidePaymaster,
  deployMockDepositPool,
  deployOxideAccountFactory,
  deployRegistryAndSIPAFactory,
  deployResolverVerifierAndZkTranscriptLib,
  deployZKTranscriptLib,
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
  encodeUpdateUserResolver,
  encodeUpdateUserStealthPublicKey,
  encodeUserSignup,
  getUser,
  predictSIPA,
  readResolver,
  readUserAddress,
  resolverSignup,
  resolveName,
  resolveWithProof,
  updateResolverDepositPool,
  updateResolverL2Address,
  userSignup,
} from './registry.js';
export type {
  DomainAuthArg,
  K1PointArg,
  NameClaimTypedData,
  NameClaimTypedDataArgs,
  ResolverSignupArg,
  SipaDeployArgs,
  UserArg,
} from './registry.js';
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
export { maybeWaitForReceipt } from './write_receipt.js';
// Paymaster: signature-gated sponsorship.
export {
  encodeOxidePaymasterData,
  fundPaymaster,
  getPaymasterDeposit,
  getPaymasterHash,
  packPaymasterAndData,
} from './paymaster.js';
export { encodeSweep, getSipaSweeps } from './sipa.js';
export type { SweepArgs, SweepEvent } from './sipa.js';
