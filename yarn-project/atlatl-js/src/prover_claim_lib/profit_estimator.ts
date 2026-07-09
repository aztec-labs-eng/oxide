import { RewardContext, RewardFloors } from '@oxide/l1-contracts/pool.js';

import type { Hex } from 'viem';

import { poolBatchGas } from '../pool_gas_model/index.js';
import { PriceOracle } from '../price_oracle/index.js';
import { ClaimPolicy, ProverPortalConfig } from './types.js';

const BPS_DENOMINATOR = 10_000n;

export interface CandidateClaim {
  rewardContext: RewardContext;
  // The `claimData` the Pool forwards to the Portal, used to price the op's calldata gas from real bytes.
  // Omit it (e.g. forward-looking epoch estimates that haven't assembled claims) to fall back to the flat model.
  claimData?: Hex;
}

export async function estimateBatchProfit<T extends CandidateClaim>({
  portal,
  claims,
  priceOracle,
  policy: {
    minClaimReward,
    minBatchReward,
    minClaimProfit,
    minClaimProfitMarginBps,
    minBatchProfit,
    minBatchProfitMarginBps,
  },
  batchGasLimit,
}: {
  portal: ProverPortalConfig;
  claims: T[];
  priceOracle: PriceOracle;
  policy: ClaimPolicy;
  batchGasLimit: bigint;
}): Promise<{ rewardValue: bigint; batchGas: bigint; candidates: T[] }> {
  const token = portal.context.token;

  const gasPriceWei = await priceOracle.getGasCost(1n);
  const baseFeeWei = await priceOracle.getBaseFee();
  const floors = { perOp: minClaimReward, batch: minBatchReward };

  // Sort claims by tip in descending order.
  const sortedClaims = claims.sort((a, b) => (b.rewardContext.tip > a.rewardContext.tip ? 1 : -1));

  const candidates: T[] = [];
  const contexts: RewardContext[] = [];
  const opData: Hex[] = [];
  let batchQuote = await quote(portal, contexts, undefined, gasPriceWei, baseFeeWei, floors);

  for (const claim of sortedClaims) {
    const tentativeQuote = await quote(
      portal,
      [...contexts, claim.rewardContext],
      claim.claimData ? [...opData, claim.claimData] : undefined,
      gasPriceWei,
      baseFeeWei,
      floors,
    );
    const marginalGas = tentativeQuote.totalGas - batchQuote.totalGas;
    const marginalSubsidy =
      tentativeQuote.subsidy > batchQuote.subsidy ? tentativeQuote.subsidy - batchQuote.subsidy : 0n;

    const reward = claim.rewardContext.tip + marginalSubsidy;
    if (reward < minClaimReward) {
      continue;
    }

    // If adding the new claim will exceed the batch gas limit, skip it.
    if (tentativeQuote.totalGas > batchGasLimit) {
      continue;
    }

    const [rewardValue, gasCostValue] = await Promise.all([
      priceOracle.getTokenPrice(token, reward),
      gasValue(priceOracle, marginalGas),
    ]);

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

    candidates.push(claim);
    contexts.push(claim.rewardContext);
    if (claim.claimData) {
      opData.push(claim.claimData);
    }
    batchQuote = tentativeQuote;
  }

  if (candidates.length === 0) {
    return { rewardValue: 0n, batchGas: 0n, candidates: [] };
  }

  if (opData.length && opData.length !== contexts.length) {
    throw new Error('Op data must be provided for all claims or none of them.');
  }

  const batchGas = batchQuote.totalGas;
  const totalTip = contexts.reduce((sum, ctx) => sum + ctx.tip, 0n);
  const [rewardValue, gasCostValue] = await Promise.all([
    priceOracle.getTokenPrice(token, totalTip + batchQuote.subsidy),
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

async function quote(
  { portalGasModel, subsidyModel }: ProverPortalConfig,
  contexts: RewardContext[],
  opData: Hex[] | undefined,
  gasPriceWei: bigint,
  baseFeeWei: bigint,
  floors: RewardFloors,
): Promise<{ totalGas: bigint; subsidy: bigint }> {
  // atlatl-js only supports prover claims that settle through the strict `processProverClaims` entrypoint (allowingSkip: false).
  const poolGas = poolBatchGas(contexts, { allowingSkip: false, forProver: true, floors });
  const portalGas = await portalGasModel.batchGas(contexts, opData);
  const { subsidyManagerGas, subsidy } = await subsidyModel.quoteBatch(contexts, {
    gasPriceWei,
    baseFeeWei,
    allowingSkip: false,
  });
  return { totalGas: poolGas + portalGas + subsidyManagerGas, subsidy };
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
