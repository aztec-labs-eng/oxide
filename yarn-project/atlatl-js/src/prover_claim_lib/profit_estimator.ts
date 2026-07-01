import { RewardContext } from '@oxide/l1-contracts/pool.js';
import { SubsidyManagerContract } from '@oxide/l1-contracts/subsidy_manager.js';

import { PriceOracle } from '../price_oracle/index.js';
import { ClaimPolicy, ProverPoolGasModel, ProverPortalConfig } from './types.js';

const BPS_DENOMINATOR = 10_000n;

export interface CandidateClaim {
  operationGas: bigint;
  rewardContext: RewardContext;
}

export async function estimateBatchProfit<T extends CandidateClaim>({
  portal,
  claims,
  subsidyManager,
  priceOracle,
  policy: { minClaimProfit, minClaimProfitMarginBps, minBatchProfit, minBatchProfitMarginBps, minProverReward },
  poolGasModel: { baseBatchGas, perClaimGas },
  batchGasLimit,
}: {
  portal: ProverPortalConfig;
  claims: T[];
  subsidyManager: SubsidyManagerContract;
  priceOracle: PriceOracle;
  policy: ClaimPolicy;
  poolGasModel: ProverPoolGasModel;
  batchGasLimit: bigint;
}): Promise<{ rewardValue: bigint; batchGas: bigint; candidates: T[] }> {
  const token = portal.context.token;
  // Sort claims by tip in descending order.
  const sortedClaims = claims.sort((a, b) => (b.rewardContext.tip > a.rewardContext.tip ? 1 : -1));

  let accumulated = {
    claimGas: 0n,
    totalReward: 0n,
    totalSubsidy: 0n,
  };
  const candidates: T[] = [];

  for (const claim of sortedClaims) {
    const { operationGas, rewardContext } = claim;
    const tmp = { ...accumulated };

    const subsidy = await subsidyManager.proverSubsidy(
      portal.context.l1Portal,
      rewardContext,
      accumulated.totalSubsidy,
    );
    tmp.totalSubsidy += subsidy;

    const reward = rewardContext.tip + subsidy;
    if (reward < minProverReward) {
      continue;
    }

    const gas = perClaimGas + portal.gasModel.subsidyGas + operationGas;
    tmp.claimGas += gas;

    const [rewardValue, gasCostValue] = await Promise.all([
      priceOracle.getTokenPrice(token, reward),
      gasValue(priceOracle, gas),
    ]);
    tmp.totalReward += reward;

    const profit = rewardValue - gasCostValue;
    const isClaimProfitable = isProfitable({
      profit,
      rewardValue,
      minProfit: minClaimProfit,
      minProfitMarginBps: minClaimProfitMarginBps,
    });
    if (!isClaimProfitable) {
      continue;
    }

    // If adding the new claim will exceed the batch gas limit, skip it.
    const tmpBatchGas = computeBatchGas({ ...tmp, baseBatchGas, portal });
    if (tmpBatchGas > batchGasLimit) {
      continue;
    }

    accumulated = tmp;
    candidates.push(claim);
  }

  if (candidates.length === 0) {
    return { rewardValue: 0n, batchGas: 0n, candidates: [] };
  }

  const batchGas = computeBatchGas({ ...accumulated, baseBatchGas, portal });
  const [rewardValue, gasCostValue] = await Promise.all([
    priceOracle.getTokenPrice(token, accumulated.totalReward),
    gasValue(priceOracle, batchGas),
  ]);
  const profit = rewardValue - gasCostValue;
  const isBatchProfitable = isProfitable({
    profit,
    rewardValue,
    minProfit: minBatchProfit,
    minProfitMarginBps: minBatchProfitMarginBps,
  });
  if (!isBatchProfitable) {
    return { rewardValue: 0n, batchGas: 0n, candidates: [] };
  }

  return { rewardValue, batchGas, candidates };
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

function computeBatchGas({
  claimGas,
  totalSubsidy,
  totalReward,
  baseBatchGas,
  portal,
}: {
  claimGas: bigint;
  totalSubsidy: bigint;
  totalReward: bigint;
  baseBatchGas: bigint;
  portal: ProverPortalConfig;
}): bigint {
  let batchGas = baseBatchGas + claimGas;
  if (totalSubsidy > 0n) {
    batchGas += portal.gasModel.subsideReleaseFundsGas;
  }
  if (totalReward > totalSubsidy) {
    batchGas += portal.gasModel.releaseFundsGas;
  }
  return batchGas;
}

async function gasValue(priceOracle: PriceOracle, gas: bigint): Promise<bigint> {
  const gasCost = await priceOracle.getGasCost(gas);
  return await priceOracle.getNativeTokenPrice(gasCost);
}
