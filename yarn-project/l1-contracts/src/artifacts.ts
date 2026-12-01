// Barrel re-export of the typed (`as const`) ABI + bytecode constants emitted by
// `scripts/gen_abis.mjs`. Use these everywhere instead of `assert { type: 'json' }` imports of
// the foundry artifacts — viem's contract-handle inference only narrows method return types
// when the ABI is an `as const` literal the TS compiler can see.

export { CertManagerAbi, CertManagerBytecode } from './abis/CertManager.js';
export { FrozenNotesRefundVerifierAbi, FrozenNotesRefundVerifierBytecode } from './abis/FrozenNotesRefundVerifier.js';
export {
  FrozenDepositsRefundVerifierAbi,
  FrozenDepositsRefundVerifierBytecode,
} from './abis/FrozenDepositsRefundVerifier.js';
export {
  UnprocessedDepositRefundVerifierAbi,
  UnprocessedDepositRefundVerifierBytecode,
} from './abis/UnprocessedDepositRefundVerifier.js';
export { MockCertManagerAbi, MockCertManagerBytecode } from './abis/MockCertManager.js';
export { MockNitroValidatorAbi, MockNitroValidatorBytecode } from './abis/MockNitroValidator.js';
export { TestERC20Abi } from '@aztec-foundation/l1-artifacts/TestERC20Abi';
export { TestERC20Bytecode } from '@aztec-foundation/l1-artifacts/TestERC20Bytecode';
export { NitroValidatorAbi, NitroValidatorBytecode } from './abis/NitroValidator.js';
export { TeeRegistryAbi, TeeRegistryBytecode } from './abis/TeeRegistry.js';
export { FirstProverProofSubmitterAbi, FirstProverProofSubmitterBytecode } from './abis/FirstProverProofSubmitter.js';
export { ErrorsAbi } from './abis/Errors.js';
export { ProverSubsidyAbi, ProverSubsidyBytecode } from './abis/ProverSubsidy.js';
export { OxidePortalAbi, OxidePortalBytecode } from './abis/OxidePortal.js';
export { PortalFactoryAbi, PortalFactoryBytecode } from './abis/PortalFactory.js';
export { VerifiedOxidePortalAbi } from './abis/VerifiedOxidePortal.js';
export { VerifiedPortalFactoryAbi, VerifiedPortalFactoryBytecode } from './abis/VerifiedPortalFactory.js';
export { MockRollupAbi, MockRollupBytecode } from './abis/MockRollup.js';
export { TestCertManagerAbi, TestCertManagerBytecode } from './abis/TestCertManager.js';
export { TestDepositorAbi, TestDepositorBytecode } from './abis/TestDepositor.js';
