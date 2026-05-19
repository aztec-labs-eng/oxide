import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { MockVerifierAbi } from '@aztec/l1-artifacts/MockVerifierAbi';
import { MockVerifierBytecode } from '@aztec/l1-artifacts/MockVerifierBytecode';

/**
 * Deploys the always-accept `MockVerifier` from `@aztec/l1-artifacts` as a stand-in for one of
 * the real escape-door HonkVerifiers (`FrozenNotesEscapeDoorVerifier` /
 * `UnclaimedDepositEscapeDoorVerifier`). Lets a deployment go live without first generating a
 * circuit-bound verifier — every escape-door proof submitted to the portal will be accepted, so
 * this is only appropriate for early dev / Sepolia trials. Production deployments must wire in
 * the real verifiers instead.
 */
export async function deployMockProofVerifier(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, MockVerifierAbi, MockVerifierBytecode);
  return address;
}
