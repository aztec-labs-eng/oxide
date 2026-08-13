import { RewardContext } from '@oxide/l1-contracts/pool.js';

import { selectProfitableBatch } from '../batch_selection.js';
import { ChainlinkPriceOracle } from '../chainlink_price_oracle.js';
import { ClaimPolicy } from './types.js';

const BPS_DENOMINATOR = 10_000n;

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
  policy: { maxItemsPerBatch, minBatchProfit, minBatchProfitMarginBps },
  batchGasLimit,
  quote,
}: {
  claims: T[];
  priceOracle: ChainlinkPriceOracle;
  /** The L1 gas price the batch is quoted and checked at. */
  effectiveGasPriceWei: bigint;
  policy: ClaimPolicy;
  batchGasLimit: bigint;
  quote: (claims: readonly T[]) => Promise<{ totalGas: bigint; subsidy: bigint }>;
}): Promise<{ rewardValue: bigint; batchGas: bigint; candidates: T[] }> {
  // Rewards are in the 18-decimal USD-pegged Portal underlying, so they are already on the oracle's quote scale.
  const isBatchProfitable = async (gas: bigint, reward: bigint): Promise<boolean> => {
    const gasCostValue = await priceOracle.weiToUSD(gas * effectiveGasPriceWei);
    return isProfitable({
      profit: reward - gasCostValue,
      rewardValue: reward,
      minProfit: minBatchProfit,
      minProfitMarginBps: minBatchProfitMarginBps,
    });
  };

  const { batch: candidates, quote: finalQuote } = await selectProfitableBatch(claims, quote, {
    tipOf: c => c.rewardContext.tip,
    maxItemsPerBatch,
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

function isProfitable({
  profit,
  rewardValue,
  minProfit,
  minProfitMarginBps,
}: {
  profit: bigint;
  rewardValue: bigint;
  minProfit: bigint;
  minProfitMarginBps: bigint;
}): boolean {
  return profit >= minProfit && profit * BPS_DENOMINATOR >= rewardValue * minProfitMarginBps;
}
