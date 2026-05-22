// Barrel re-export of the typed (`as const`) ABI + bytecode constants emitted by
// `scripts/gen_abis.mjs`. Use these everywhere instead of `assert { type: 'json' }` imports of
// the foundry artifacts — viem's contract-handle inference only narrows method return types
// when the ABI is an `as const` literal the TS compiler can see.

export { CertManagerAbi, CertManagerBytecode } from './abis/CertManager.js';
export {
  FrozenNotesEscapeDoorVerifierAbi,
  FrozenNotesEscapeDoorVerifierBytecode,
  FrozenNotesEscapeDoorVerifierLinkReferences,
} from './abis/FrozenNotesEscapeDoorVerifier.js';
export {
  FrozenMessageEscapeDoorVerifierAbi,
  FrozenMessageEscapeDoorVerifierBytecode,
  FrozenMessageEscapeDoorVerifierLinkReferences,
} from './abis/FrozenMessageEscapeDoorVerifier.js';
export { FrozenNotesRelationsLibAbi, FrozenNotesRelationsLibBytecode } from './abis/FrozenNotesRelationsLib.js';
export {
  FrozenMessageRelationsLibAbi,
  FrozenMessageRelationsLibBytecode,
} from './abis/FrozenMessageRelationsLib.js';
export { MockCertManagerAbi, MockCertManagerBytecode } from './abis/MockCertManager.js';
export { MockNitroValidatorAbi, MockNitroValidatorBytecode } from './abis/MockNitroValidator.js';
export { MockPredicateAbi, MockPredicateBytecode } from './abis/MockPredicate.js';
export { OxideTestERC20Abi, OxideTestERC20Bytecode } from './abis/OxideTestERC20.js';
export { NitroValidatorAbi, NitroValidatorBytecode } from './abis/NitroValidator.js';
export { TEEPortalAbi, TEEPortalBytecode } from './abis/TEEPortal.js';
