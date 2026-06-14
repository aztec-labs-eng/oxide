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
  ResolverSignupArg,
  UserArg,
  UserSignupChallengeArgs,
  WebAuthnAuthArg,
} from './registry.js';
