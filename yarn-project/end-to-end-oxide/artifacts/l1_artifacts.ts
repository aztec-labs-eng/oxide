import TEEPortalArtifact from '../../../l1-contracts/out/TEEPortal.sol/TEEPortal.json' with { type: 'json' };
import MockPredicateArtifact from '../../../l1-contracts/out/MockPredicate.sol/MockPredicate.json' with { type: 'json' };

export const TEEPortalAbi = TEEPortalArtifact.abi;
export const TEEPortalBytecode = TEEPortalArtifact.bytecode.object as `0x${string}`;
export const MockPredicateAbi = MockPredicateArtifact.abi;
export const MockPredicateBytecode = MockPredicateArtifact.bytecode.object as `0x${string}`;

export { MockVerifierAbi, MockVerifierBytecode, TestERC20Abi, TestERC20Bytecode } from '@aztec/l1-artifacts';
