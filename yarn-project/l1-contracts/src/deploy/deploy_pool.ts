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
 * `subsidyManager` is pinned as an immutable. `rollup` is pinned so the Pool can read its
 * outbox (via `rollup.getOutbox()`) and rollup version for the prover-claim Outbox-membership
 * checks. `owner` is the address that may call `registerPortal`.
 */
export async function deployPool(
  client: ExtendedViemWalletClient,
  subsidyManager: EthAddress,
  rollup: EthAddress,
  owner: EthAddress,
): Promise<EthAddress> {
  const { address } = await deployL1Contract(client, PoolAbi, PoolBytecode, [
    subsidyManager.toString(),
    rollup.toString(),
    owner.toString(),
  ]);
  return address;
}
