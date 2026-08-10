// Profitability helpers for the FPC funding bounty race. All USD values are 1e18 fixed point.
import type { ViemPublicClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { FPCFunderContract } from '@oxide/l1-contracts';

/** The portal-token bounty the caller of `FPCFunder.swapToFeeJuiceAndDeposit` would receive right now. */
export function estimateBounty(client: ViemPublicClient, fpcFunder: EthAddress): Promise<bigint> {
  return new FPCFunderContract(client, fpcFunder).getBounty();
}

/**
 * Whether landing the swap is worth it for this relayer: the bounty must cover the L1 gas cost plus the
 * configured minimum profit. `bountyValueUsd` and `gasCostValueUsd` are priced by the submitter from
 * TS-side feeds (Chainlink over RPC; never an on-chain consultation).
 */
export function evaluateProfit(bountyValueUsd: bigint, gasCostValueUsd: bigint, minProfitUsd: bigint): boolean {
  return bountyValueUsd >= gasCostValueUsd + minProfitUsd;
}
