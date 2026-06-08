import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { PoolAbi, PoolBytecode } from '../abis/Pool.js';

/**
 * Deploys the Atlatl `Pool`. The Portal pins this address as its `POOL` immutable and trusts
 * it as the only caller authorised to submit tipped withdrawals and to drain accrued tips via
 * the Portal's `release` rail.
 *
 * `owner` is responsible for registering each Portal once the Portal exists.
 */
export async function deployPool(client: ExtendedViemWalletClient, owner: EthAddress): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, PoolAbi, PoolBytecode, [owner.toString()]);
  return address;
}
