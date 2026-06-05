import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { PoolAbi, PoolBytecode } from '../abis/Pool.js';

/**
 * Deploys the `Pool` stub. The Portal pins this address as `TIP_POOL` and trusts it as the only
 * caller authorised to submit tipped withdrawals and to drain accrued tips via
 * `TEEPortal.release`. Reward accounting / batched processing / prover claims will land in
 * follow-up tasks.
 */
export async function deployPool(client: ExtendedViemWalletClient): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, PoolAbi, PoolBytecode, []);
  return address;
}
