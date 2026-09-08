import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { PoolAbi, PoolBytecode } from '../abis/Pool.js';

/** One rollup version's Atlatl Pool. It charges whatever fee its caller names out of the deposit that caller is
 *  making, so it pins none of its own; a blessed SIPA passes the immutable its implementation carries. */
export async function deployPool(
  client: ExtendedViemWalletClient,
  rollup: EthAddress,
  owner: EthAddress,
  nameRegistry: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, PoolAbi, PoolBytecode, [
    rollup.toString(),
    owner.toString(),
    nameRegistry.toString(),
  ]);
  return address;
}
