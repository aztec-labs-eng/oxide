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
  DepositFeeStoreAbi,
  DepositFeeStoreBytecode,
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
  deployDepositFeeStore,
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
export { SubsidyManagerContract } from './subsidy_manager.js';

// Periphery: name registry + stealth-deposit resolver.
export {
  MockDepositPoolAbi,
  MockDepositPoolBytecode,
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
  deployMockDepositPool,
  deployRegistry,
  deployResolverVerifier,
  deployZKTranscriptLib,
  linkBytecode,
} from './deploy/index.js';
export type { LinkLibraries, LinkReferences } from './deploy/index.js';
export {
  buildNameClaimTypedData,
  computeUserSignupChallenge,
  encodeResolve,
  predictDepositAddress,
  readResolver,
  readUser,
  readUserIdentifier,
  resolverSignup,
  resolveName,
  resolveWithProof,
  userSignup,
} from './registry.js';
export type {
  AuthKeyArg,
  DomainAuthArg,
  K1PointArg,
  NameClaimTypedData,
  NameClaimTypedDataArgs,
  R1PointArg,
  RegistryResolver,
  RegistryUser,
  ResolverSignupArg,
  UserArg,
  UserSignupChallengeArgs,
  WebAuthnAuthArg,
} from './registry.js';
