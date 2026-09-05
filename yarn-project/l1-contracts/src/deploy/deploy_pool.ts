import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { PoolAbi, PoolBytecode } from '../abis/Pool.js';

/** One rollup version's Atlatl Pool. `depositFeeStore` is the environment's one fee store, pinned here: the Pool
 *  charges every relayed deposit from it, so no caller supplies one. The version's intent implementations must be
 *  deployed against this same store or `SIPAFactory.bless` refuses them. */
export async function deployPool(
  client: ExtendedViemWalletClient,
  rollup: EthAddress,
  owner: EthAddress,
  nameRegistry: EthAddress,
  depositFeeStore: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, PoolAbi, PoolBytecode, [
    rollup.toString(),
    owner.toString(),
    nameRegistry.toString(),
    depositFeeStore.toString(),
  ]);
  return address;
}
