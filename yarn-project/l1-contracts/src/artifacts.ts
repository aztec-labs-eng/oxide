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
export { PoolAbi, PoolBytecode } from './abis/Pool.js';
export { DepositGatewayAbi, DepositGatewayBytecode } from './abis/DepositGateway.js';
export { Curve3PoolSwapAdapterAbi, Curve3PoolSwapAdapterBytecode } from './abis/Curve3PoolSwapAdapter.js';
export { IWithdrawalExecutorAbi } from './abis/IWithdrawalExecutor.js';
export { PlainWithdrawalExecutorAbi, PlainWithdrawalExecutorBytecode } from './abis/PlainWithdrawalExecutor.js';
export { FirstProverProofSubmitterAbi, FirstProverProofSubmitterBytecode } from './abis/FirstProverProofSubmitter.js';
export { DepositFeeStoreAbi, DepositFeeStoreBytecode } from './abis/DepositFeeStore.js';
export { DepositSubsidyManagerAbi, DepositSubsidyManagerBytecode } from './abis/DepositSubsidyManager.js';
export { IDepositSubsidyManagerAbi } from './abis/IDepositSubsidyManager.js';
export { IFPCFunderAbi } from './abis/IFPCFunder.js';
export { ErrorsAbi } from './abis/Errors.js';
export { WithdrawalSubsidyManagerAbi, WithdrawalSubsidyManagerBytecode } from './abis/WithdrawalSubsidyManager.js';
export { ProverSubsidyManagerAbi, ProverSubsidyManagerBytecode } from './abis/ProverSubsidyManager.js';
export { OxidePortalAbi, OxidePortalBytecode } from './abis/OxidePortal.js';
export { TestCertManagerAbi, TestCertManagerBytecode } from './abis/TestCertManager.js';

// Periphery: name registry + stealth-deposit resolver.
export { MockDepositPoolAbi, MockDepositPoolBytecode } from './abis/MockDepositPool.js';
export { MockVerifierAbi, MockVerifierBytecode } from './abis/MockVerifier.js';
export { MockV3AggregatorAbi, MockV3AggregatorBytecode } from './abis/MockV3Aggregator.js';
export { AccountRegistryAbi, AccountRegistryBytecode } from './abis/AccountRegistry.js';
export { RegistrationControllerAbi, RegistrationControllerBytecode } from './abis/RegistrationController.js';
export { SIPAAbi, SIPABytecode } from './abis/SIPA.js';
export { SIPAFactoryAbi, SIPAFactoryBytecode } from './abis/SIPAFactory.js';
export { SIPAResolverAbi, SIPAResolverBytecode } from './abis/SIPAResolver.js';
export { OperationExecutorAbi, OperationExecutorBytecode } from './abis/OperationExecutor.js';
export { MockOperationAbi, MockOperationBytecode } from './abis/MockOperation.js';
export { FPCFunderTestnetAbi, FPCFunderTestnetBytecode } from './abis/FPCFunderTestnet.js';
export { MockSwapRouterAbi, MockSwapRouterBytecode } from './abis/MockSwapRouter.js';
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
