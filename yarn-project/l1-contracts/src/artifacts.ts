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
export { OxideTestERC20Abi, OxideTestERC20Bytecode } from './abis/OxideTestERC20.js';
export { NitroValidatorAbi, NitroValidatorBytecode } from './abis/NitroValidator.js';
export { PoolAbi, PoolBytecode } from './abis/Pool.js';
export { SubsidyManagerAbi, SubsidyManagerBytecode } from './abis/SubsidyManager.js';
export { TEEPortalAbi, TEEPortalBytecode } from './abis/TEEPortal.js';
export { TestCertManagerAbi, TestCertManagerBytecode } from './abis/TestCertManager.js';
