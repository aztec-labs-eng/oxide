// Barrel re-export of the typed (`as const`) ABI + bytecode constants emitted by
// `scripts/gen_abis.mjs`. Use these everywhere instead of `assert { type: 'json' }` imports of
// the foundry artifacts — viem's contract-handle inference only narrows method return types
// when the ABI is an `as const` literal the TS compiler can see.

export { CertManagerAbi, CertManagerBytecode } from './abis/CertManager.js';
export {
  FrozenNotesRefundVerifierAbi,
  FrozenNotesRefundVerifierBytecode,
  FrozenNotesRefundVerifierLinkReferences,
} from './abis/FrozenNotesRefundVerifier.js';
export {
  FrozenDepositRefundVerifierAbi,
  FrozenDepositRefundVerifierBytecode,
  FrozenDepositRefundVerifierLinkReferences,
} from './abis/FrozenDepositRefundVerifier.js';
export {
  UnprocessedDepositRefundVerifierAbi,
  UnprocessedDepositRefundVerifierBytecode,
  UnprocessedDepositRefundVerifierLinkReferences,
} from './abis/UnprocessedDepositRefundVerifier.js';
export { FrozenNotesRelationsLibAbi, FrozenNotesRelationsLibBytecode } from './abis/FrozenNotesRelationsLib.js';
export { FrozenDepositRelationsLibAbi, FrozenDepositRelationsLibBytecode } from './abis/FrozenDepositRelationsLib.js';
export {
  UnprocessedDepositRelationsLibAbi,
  UnprocessedDepositRelationsLibBytecode,
} from './abis/UnprocessedDepositRelationsLib.js';
export { MockCertManagerAbi, MockCertManagerBytecode } from './abis/MockCertManager.js';
export { MockNitroValidatorAbi, MockNitroValidatorBytecode } from './abis/MockNitroValidator.js';
export { TestERC20Abi } from '@aztec/l1-artifacts/TestERC20Abi';
export { TestERC20Bytecode } from '@aztec/l1-artifacts/TestERC20Bytecode';
export { NitroValidatorAbi, NitroValidatorBytecode } from './abis/NitroValidator.js';
export { PlainWithdrawalExecutorAbi, PlainWithdrawalExecutorBytecode } from './abis/PlainWithdrawalExecutor.js';
export { FirstProverProofSubmitterAbi, FirstProverProofSubmitterBytecode } from './abis/FirstProverProofSubmitter.js';
export { DepositSubsidyAbi, DepositSubsidyBytecode } from './abis/DepositSubsidy.js';
export { IFPCFunderAbi } from './abis/IFPCFunder.js';
export { ErrorsAbi } from './abis/Errors.js';
export { WithdrawalSubsidyAbi, WithdrawalSubsidyBytecode } from './abis/WithdrawalSubsidy.js';
export { ProverSubsidyAbi, ProverSubsidyBytecode } from './abis/ProverSubsidy.js';
export { OxidePortalAbi, OxidePortalBytecode } from './abis/OxidePortal.js';
export { TestCertManagerAbi, TestCertManagerBytecode } from './abis/TestCertManager.js';

// Periphery: name registry + stealth-deposit resolver.
export { MockPortalAbi, MockPortalBytecode } from './abis/MockPortal.js';
export { MockLegacyDepositPoolAbi, MockLegacyDepositPoolBytecode } from './abis/MockLegacyDepositPool.js';
export { MockVerifierAbi, MockVerifierBytecode } from './abis/MockVerifier.js';
export { MockV3AggregatorAbi, MockV3AggregatorBytecode } from './abis/MockV3Aggregator.js';
export { NameRegistryAbi, NameRegistryBytecode } from './abis/NameRegistry.js';
export { AccountMetadataRegistryAbi, AccountMetadataRegistryBytecode } from './abis/AccountMetadataRegistry.js';
export { RegistrationControllerAbi, RegistrationControllerBytecode } from './abis/RegistrationController.js';
export { NamePortalAbi, NamePortalBytecode } from './abis/NamePortal.js';
export { SIPAAbi, SIPABytecode } from './abis/SIPA.js';
export { DepositSIPAAbi, DepositSIPABytecode } from './abis/DepositSIPA.js';
export { RegistrationSIPAAbi, RegistrationSIPABytecode } from './abis/RegistrationSIPA.js';
export { SIPAFactoryAbi, SIPAFactoryBytecode } from './abis/SIPAFactory.js';
export { SIPAResolverAbi, SIPAResolverBytecode } from './abis/SIPAResolver.js';
export { OperationExecutorAbi, OperationExecutorBytecode } from './abis/OperationExecutor.js';
export { MockOperationAbi, MockOperationBytecode } from './abis/MockOperation.js';
export { FPCFunderTestnetAbi, FPCFunderTestnetBytecode } from './abis/FPCFunderTestnet.js';
export { FPCFunderDAIAbi, FPCFunderDAIBytecode } from './abis/FPCFunderDAI.js';
export { MockSwapRouterAbi, MockSwapRouterBytecode } from './abis/MockSwapRouter.js';
// Swap-on-withdraw feature (disposable — purge these with `src/swap_on_withdraw.ts`).
export { SwapEscrowAbi, SwapEscrowBytecode } from './abis/SwapEscrow.js';
export { SwapEscrowFactoryAbi, SwapEscrowFactoryBytecode } from './abis/SwapEscrowFactory.js';
export { MockUniversalRouterAbi, MockUniversalRouterBytecode } from './abis/MockUniversalRouter.js';
export { MockCurve3PoolAbi, MockCurve3PoolBytecode } from './abis/MockCurve3Pool.js';
export { OxideAccountAbi, OxideAccountBytecode } from './abis/OxideAccount.js';
export { OxideAccountFactoryAbi, OxideAccountFactoryBytecode } from './abis/OxideAccountFactory.js';
export { EntryPointAbi, EntryPointBytecode } from './abis/EntryPoint.js';
export { OxidePaymasterAbi, OxidePaymasterBytecode } from './abis/OxidePaymaster.js';
export {
  ResolverVerifierAbi,
  ResolverVerifierBytecode,
  ResolverVerifierLinkReferences,
} from './abis/ResolverVerifier.js';
export { ZKTranscriptLibAbi, ZKTranscriptLibBytecode } from './abis/ZKTranscriptLib.js';
export { ResolverRelationsLibAbi, ResolverRelationsLibBytecode } from './abis/ResolverRelationsLib.js';

// The SIPA v2 resolution module, its deposit-intent implementation, and the three linked libraries.
export { ResolverV2Abi, ResolverV2Bytecode, ResolverV2LinkReferences } from './abis/ResolverV2.js';
export { DepositSIPAV2Abi, DepositSIPAV2Bytecode } from './abis/DepositSIPAV2.js';
export { PairingAbi, PairingBytecode } from './abis/Pairing.js';
export { HashToG1Abi, HashToG1Bytecode } from './abis/HashToG1.js';
export { Poseidon2Abi, Poseidon2Bytecode } from './abis/Poseidon2.js';
