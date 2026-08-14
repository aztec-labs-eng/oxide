import { RewardContext } from '@oxide/l1-contracts/pool.js';

import { selectProfitableBatch } from '../batch_selection.js';
import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';

// Start the quote well under the tx gas cap so the trim loop rarely runs; the gas cap alone bounds the tx.
// TODO(benesjan): Smarter estimation of batch size post v1.
const MAX_CLAIMS_PER_BATCH = 100;

export interface CandidateClaim {
  rewardContext: RewardContext;
}

/**
 * Select the profitable prover claims from `claims`: fill to the item and tx-gas caps (highest tip first),
 * then drop the lowest-tip claim until the batch fits the gas limit and clears the batch profit floor.
 */
export async function estimateBatchProfit<T extends CandidateClaim>({
  claims,
  priceOracle,
  effectiveGasPriceWei,
  minBatchProfit,
  batchGasLimit,
  quote,
}: {
  claims: T[];
  priceOracle: ChainlinkPriceOracle;
  /** The L1 gas price the batch is quoted and checked at. */
  effectiveGasPriceWei: bigint;
  minBatchProfit: bigint;
  batchGasLimit: bigint;
  quote: (claims: readonly T[]) => Promise<{ totalGas: bigint; subsidy: bigint }>;
}): Promise<{ rewardValue: bigint; batchGas: bigint; candidates: T[] }> {
  // Rewards are in the 18-decimal USD-pegged Portal underlying, so they are already on the oracle's quote scale.
  const isBatchProfitable = async (gas: bigint, reward: bigint): Promise<boolean> => {
    const gasCostValue = await priceOracle.weiToUSD(gas * effectiveGasPriceWei);
    return reward - gasCostValue >= minBatchProfit;
  };

  const { batch: candidates, quote: finalQuote } = await selectProfitableBatch(claims, quote, {
    tipOf: c => c.rewardContext.tip,
    maxItemsPerBatch: MAX_CLAIMS_PER_BATCH,
    maxBatchGas: batchGasLimit,
    isBatchProfitable,
  });

  if (candidates.length === 0) {
    return { rewardValue: 0n, batchGas: 0n, candidates: [] };
  }

  const { totalGas, subsidy } = finalQuote;
  const totalTip = candidates.reduce((sum, c) => sum + c.rewardContext.tip, 0n);
  return { rewardValue: totalTip + subsidy, batchGas: totalGas, candidates };
}
