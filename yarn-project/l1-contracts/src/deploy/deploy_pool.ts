import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { PoolAbi, PoolBytecode } from '../abis/Pool.js';

/**
 * Deploys the Atlatl `Pool`. The Portal pins this address as its `POOL` immutable and trusts
 * it as the only caller authorised to submit tipped withdrawals and to drain accrued tips via
 * the Portal's `release` rail. The caller is also responsible for registering each Portal
 * (`pool.registerPortal(portal)`) once the Portal exists.
 *
 * `subsidyManager` is pinned as an immutable. `owner` is the address that may call
 * `registerPortal`. Prover-claim wiring lands on `lw/pool_prover_claims`.
 */
export async function deployPool(
  client: ExtendedViemWalletClient,
  subsidyManager: EthAddress,
  owner: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, PoolAbi, PoolBytecode, [
    subsidyManager.toString(),
    owner.toString(),
  ]);
  return address;
}
