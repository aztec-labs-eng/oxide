import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { PoolAbi, PoolBytecode } from '../abis/Pool.js';

/// Deploys the Atlatl `Pool`. Does not register any Portal — the caller does that once the Portal exists.
export async function deployPool(
  client: ExtendedViemWalletClient,
  rollup: EthAddress,
  owner: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, PoolAbi, PoolBytecode, [rollup.toString(), owner.toString()]);
  return address;
}
