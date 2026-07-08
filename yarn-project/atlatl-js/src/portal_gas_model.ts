import { RewardContext } from '@oxide/l1-contracts/pool.js';

import type { Hex } from 'viem';

/**
 * Portal-side batch gas: the per-op Portal execution, its calldata, and the once-per-batch tip release, plus the
 * transaction-level premiums the batch burns regardless of subsidy policy.
 *
 * A model instance is bound to one rail (processor withdrawals or prover claims).
 */
export interface PortalGasModel {
  /**
   * @param opData Optional per-op calldata the Pool forwards to the Portal, aligned with `contexts`: the
   *               withdrawal `processData` on the processor rail, the `claimData` on the prover rail. When
   *               given, an op's calldata gas is priced from the real bytes at EIP-2028 rates.
   */
  batchGas(contexts: RewardContext[], opData?: Hex[]): Promise<bigint>;
}
