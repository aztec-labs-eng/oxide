import { RewardContext } from '@oxide/l1-contracts/pool.js';

import { selectProfitableBatch } from '../batch_selection.js';
import { PriceOracle } from '../price_oracle/index.js';
import { ClaimPolicy, ProverPortalConfig } from './types.js';

const BPS_DENOMINATOR = 10_000n;

export interface CandidateClaim {
  rewardContext: RewardContext;
}

/**
 * Select the profitable prover claims from `claims`: fill to the item and tx-gas caps (highest tip first),
 * then drop the lowest-tip claim until the batch fits the gas limit and clears the batch profit floor.
 */
export async function estimateBatchProfit<T extends CandidateClaim>({
  portal,
  claims,
  priceOracle,
  policy: { maxItemsPerBatch, minBatchProfit, minBatchProfitMarginBps },
  batchGasLimit,
  estimateGas,
}: {
  portal: ProverPortalConfig;
  claims: T[];
  priceOracle: PriceOracle;
  policy: ClaimPolicy;
  batchGasLimit: bigint;
  estimateGas: (contexts: RewardContext[], claims: T[]) => Promise<bigint>;
}): Promise<{ rewardValue: bigint; batchGas: bigint; candidates: T[] }> {
  const token = portal.context.token;
  const gasPriceWei = await priceOracle.getGasCost(1n);
  const { subsidyModel } = portal;

  const quote = async (subset: readonly T[]): Promise<{ totalGas: bigint; subsidy: bigint }> => {
    if (subset.length === 0) {
      return { totalGas: 0n, subsidy: 0n };
    }
    const contexts = subset.map(c => c.rewardContext);
    // atlatl-js only settles prover claims through the strict `processProverClaims` entrypoint (allowingSkip: false).
    const { subsidy } = await subsidyModel.quoteBatch(contexts, { gasPriceWei, allowingSkip: false });
    const totalGas = await estimateGas(contexts, [...subset]);
    return { totalGas, subsidy };
  };

  const isBatchProfitable = async (gas: bigint, reward: bigint): Promise<boolean> => {
    const [rewardValue, gasCostValue] = await Promise.all([
      priceOracle.getTokenPrice(token, reward),
      gasValue(priceOracle, gas),
    ]);
    return isProfitable({
      profit: rewardValue - gasCostValue,
      rewardValue,
      minProfit: minBatchProfit,
      minProfitMarginBps: minBatchProfitMarginBps,
    });
  };

  const candidates = await selectProfitableBatch(claims, quote, {
    tipOf: c => c.rewardContext.tip,
    maxItemsPerBatch,
    maxBatchGas: batchGasLimit,
    isBatchProfitable,
  });

  if (candidates.length === 0) {
    return { rewardValue: 0n, batchGas: 0n, candidates: [] };
  }

  const { totalGas, subsidy } = await quote(candidates);
  const totalTip = candidates.reduce((sum, c) => sum + c.rewardContext.tip, 0n);
  const rewardValue = await priceOracle.getTokenPrice(token, totalTip + subsidy);
  return { rewardValue, batchGas: totalGas, candidates };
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

async function gasValue(priceOracle: PriceOracle, gas: bigint): Promise<bigint> {
  const gasCost = await priceOracle.getGasCost(gas);
  return await priceOracle.getNativeTokenPrice(gasCost);
}
