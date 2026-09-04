import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { Buffer32 } from '@aztec/foundation/buffer';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';

import { TeeRegistryAbi, TeeRegistryBytecode } from '../abis/TeeRegistry.js';
import { TeeRegistryContract } from '../tee_registry.js';

export interface DeployTeeRegistryArgs {
  /** `keccak256(PCR0)` allow-list, fixed at construction — the registry has no owner and no approval function. */
  pcr0Hashes: Buffer32[];
  certManager: EthAddress;
  /** Must be built against `certManager` — the registry cross-checks `nitroValidator.certManager()` at construction. */
  nitroValidator: EthAddress;
  /** Aztec registry; the TEE registry resolves the rollup (and its inbox) from it by version. */
  registry: EthAddress;
  rollupVersion: bigint;
  /** The L2 recipient of the registry's registration messages. */
  l2Mirror: AztecAddress;
}

/**
 * Deploys the `TeeRegistry` and returns a ready-to-use `TeeRegistryContract` wrapper bound to the
 * deployed address.
 */
export async function deployTeeRegistry(
  client: ExtendedViemWalletClient,
  args: DeployTeeRegistryArgs,
): Promise<TeeRegistryContract> {
  const { address } = await deployL1Contract(client, TeeRegistryAbi, TeeRegistryBytecode, [
    args.pcr0Hashes.map(h => h.toString()),
    args.certManager.toString(),
    args.nitroValidator.toString(),
    args.registry.toString(),
    args.rollupVersion,
    args.l2Mirror.toString(),
  ]);
  return new TeeRegistryContract(client, address);
}
