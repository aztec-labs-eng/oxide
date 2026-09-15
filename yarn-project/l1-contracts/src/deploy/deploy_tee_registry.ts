import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { Buffer32 } from '@aztec/foundation/buffer';
import { keccak256 } from '@aztec/foundation/crypto/keccak';
import { Fr } from '@aztec/foundation/curves/bn254';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';

import { TeeRegistryAbi, TeeRegistryBytecode } from '../artifacts.js';
import { TeeRegistryContract } from '../tee_registry.js';

/**
 * The L2 recipient of every TeeRegistry registration message: a fixed sentinel. L2 readers rebuild the message
 * preimage with it and prove the message is in the L1->L2 message tree; nothing consumes the message.
 */
export const TEE_REGISTRY_L2_RECIPIENT = AztecAddress.fromFieldUnsafe(
  Fr.fromBufferReduce(keccak256(Buffer.from('oxide.tee_registry.l2_recipient'))),
);

export interface DeployTeeRegistryArgs {
  /** The single `keccak256(PCR0)` the registry accepts; set at deployment, immutable. */
  pcr0Hash: Buffer32;
  certManager: EthAddress;
  /** Must be built against `certManager` — the registry cross-checks `nitroValidator.certManager()` at construction. */
  nitroValidator: EthAddress;
  /** Aztec registry; the TEE registry resolves the rollup (and its inbox) from it by version. */
  registry: EthAddress;
  rollupVersion: bigint;
  /** The L2 recipient of the registry's registration messages; `TEE_REGISTRY_L2_RECIPIENT` outside tests. */
  l2Recipient: AztecAddress;
}

/**
 * Deploys the `TeeRegistry` and returns a ready-to-use `TeeRegistryContract` wrapper bound to the deployed address.
 */
export async function deployTeeRegistry(
  client: ExtendedViemWalletClient,
  args: DeployTeeRegistryArgs,
): Promise<TeeRegistryContract> {
  const { address } = await deployL1Contract(client, TeeRegistryAbi, TeeRegistryBytecode, [
    args.pcr0Hash.toString(),
    args.certManager.toString(),
    args.nitroValidator.toString(),
    args.registry.toString(),
    args.rollupVersion,
    args.l2Recipient.toString(),
  ]);
  return new TeeRegistryContract(client, address);
}
