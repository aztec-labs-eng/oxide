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
  SubsidyManagerAbi,
  SubsidyManagerBytecode,
  TEEPortalAbi,
  TEEPortalBytecode,
  TestCertManagerAbi,
  TestCertManagerBytecode,
} from './artifacts.js';
export {
  type AztecWiring,
  type DeployTEEPortalArgs,
  deployFrozenNotesRefundVerifier,
  deployFrozenDepositRefundVerifier,
  deployUnprocessedDepositRefundVerifier,
  deployNitroValidator,
  deployPool,
  deploySubsidyManager,
  deployTeePortal,
} from './deploy/index.js';
export { TEEPortalEventsAbi } from './events.js';
export {
  type ContractWriteResult,
  type DepositEvent,
  type TEEAddedEvent,
  type TEEBinding,
  type TEEKeys,
  type WriteOptions,
  TEEPortalContract,
} from './tee_portal.js';
export { type ProcessWithdrawalRequest, type ProverClaim, type RewardContext, PoolContract } from './pool.js';

// Periphery: name registry + stealth-deposit resolver.
export {
  EntryPointAbi,
  EntryPointBytecode,
  VerifyingPaymasterAbi,
  VerifyingPaymasterBytecode,
  MockDepositPoolAbi,
  MockDepositPoolBytecode,
  OxideAccountAbi,
  OxideAccountBytecode,
  OxideAccountFactoryAbi,
  OxideAccountFactoryBytecode,
  RegistryAbi,
  RegistryBytecode,
  ResolverVerifierAbi,
  ResolverVerifierBytecode,
  ResolverVerifierLinkReferences,
  ZKTranscriptLibAbi,
  ZKTranscriptLibBytecode,
} from './artifacts.js';
export {
  deployContract,
  deployEntryPoint,
  deployVerifyingPaymaster,
  deployMockDepositPool,
  deployOxideAccountFactory,
  deployRegistry,
  deployResolverVerifier,
  deployZKTranscriptLib,
  linkBytecode,
} from './deploy/index.js';
export type { LinkLibraries, LinkReferences } from './deploy/index.js';
export {
  buildNameClaimTypedData,
  encodeResolve,
  encodeUpdateUserL2Address,
  encodeUpdateUserNameHash,
  encodeUpdateUserResolver,
  encodeUpdateUserStealthPublicKey,
  encodeUserSignup,
  getUser,
  predictDepositAddress,
  resolverSignup,
  resolveName,
  resolveWithProof,
  userSignup,
} from './registry.js';
export type {
  DomainAuthArg,
  K1PointArg,
  NameClaimTypedData,
  NameClaimTypedDataArgs,
  ResolverSignupArg,
  UserArg,
} from './registry.js';
// ERC-4337 account: a user's stable identity, deployed by a CREATE2 factory.
export {
  type AuthKeyEntry,
  type Call,
  type R1KeyArg,
  type WebAuthnAuthArg,
  predictAccountAddress,
  buildDeployDigest,
  buildUpgradeDigest,
  deployAccount,
  encodeExecuteBatch,
  encodeUserOpSignature,
  getAuthKeyCount,
  getAuthKeys,
  getBootstrapOwner,
  isUpgraded,
  upgradeToR1,
} from './account.js';
// ERC-4337 EntryPoint: UserOp construction + submission.
export {
  type PackedUserOperation,
  type UserOpGas,
  buildUserOp,
  getAccountNonce,
  getUserOpHash,
  handleOps,
} from './entrypoint.js';
// Verifying paymaster: signature-gated sponsorship.
export {
  encodeVerifyingPaymasterData,
  fundPaymaster,
  getPaymasterDeposit,
  getPaymasterHash,
  packPaymasterAndData,
} from './paymaster.js';
