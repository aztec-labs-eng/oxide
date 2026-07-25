// Barrel over the `as const` ABI + bytecode constants emitted by `scripts/gen_abis.mjs`. Prefer these to a JSON
// import of the foundry artifact: viem only narrows a contract handle's types when the ABI is an `as const` literal.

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
export { FirstProverProofSubmitterAbi, FirstProverProofSubmitterBytecode } from './abis/FirstProverProofSubmitter.js';
export { DepositFeeStoreAbi, DepositFeeStoreBytecode } from './abis/DepositFeeStore.js';
export { DepositSubsidyManagerAbi, DepositSubsidyManagerBytecode } from './abis/DepositSubsidyManager.js';
export { IDepositSubsidyManagerAbi } from './abis/IDepositSubsidyManager.js';
export { WithdrawalSubsidyManagerAbi, WithdrawalSubsidyManagerBytecode } from './abis/WithdrawalSubsidyManager.js';
export { OxidePortalAbi, OxidePortalBytecode } from './abis/OxidePortal.js';
export { TestCertManagerAbi, TestCertManagerBytecode } from './abis/TestCertManager.js';

// Periphery
export { MockDepositPoolAbi, MockDepositPoolBytecode } from './abis/MockDepositPool.js';
export { MockVerifierAbi, MockVerifierBytecode } from './abis/MockVerifier.js';
export { MockV3AggregatorAbi, MockV3AggregatorBytecode } from './abis/MockV3Aggregator.js';
export { AccountRegistryAbi, AccountRegistryBytecode, AccountRegistryLinkReferences } from './abis/AccountRegistry.js';
export { SIPAAbi, SIPABytecode } from './abis/SIPA.js';
export { SIPAFactoryAbi, SIPAFactoryBytecode } from './abis/SIPAFactory.js';
export { OperationExecutorAbi, OperationExecutorBytecode } from './abis/OperationExecutor.js';
export { MockOperationAbi, MockOperationBytecode } from './abis/MockOperation.js';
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
