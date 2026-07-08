import { EthAddress } from '@aztec/aztec.js/addresses';
import type { ViemPublicClient } from '@aztec/ethereum/types';

import { DepositFeeStoreAbi, ISubsidyManagerAbi } from '@oxide/l1-contracts';

import type { PendingSIPASweepReason } from '../state/types.js';

/** Reward a sweep would pay the relayer, denominated in the swept token. */
export interface DepositReward {
  token: EthAddress;
  fee: bigint;
  subsidy: bigint;
  reward: bigint;
}

export interface EstimateDepositRewardParams {
  publicClient: ViemPublicClient;
  token: EthAddress;
  portal: EthAddress;
  depositFeeStore: EthAddress;
  subsidyManager?: EthAddress;
}

export async function estimateDepositReward(params: EstimateDepositRewardParams): Promise<DepositReward> {
  const fee = await params.publicClient.readContract({
    address: params.depositFeeStore.toString(),
    abi: DepositFeeStoreAbi,
    functionName: 'depositFee',
    args: [params.token.toString()],
  });
  const subsidy =
    params.subsidyManager === undefined
      ? 0n
      : await params.publicClient.readContract({
          address: params.subsidyManager.toString(),
          abi: ISubsidyManagerAbi,
          functionName: 'depositSubsidy',
          args: [params.portal.toString(), params.token.toString(), fee],
        });
  return { token: params.token, fee, subsidy, reward: fee + subsidy };
}

interface BaseEvaluateProfitParams {
  maxFeePerGas: bigint;
  /** Optional ceiling on `maxFeePerGas`. */
  maxFeePerGasCap?: bigint;
}

interface AllowUnprofitableParams extends BaseEvaluateProfitParams {
  /** Bypass the profit check entirely (test-envs, incident response). */
  allowUnprofitable: true;
}

interface ProfitCheckParams extends BaseEvaluateProfitParams {
  /** Sweep reward converted to the oracle's common quote currency. */
  rewardValue: bigint;
  /** Gas cost converted to the oracle's common quote currency. */
  gasCostValue: bigint;
  /** Minimum acceptable profit in the oracle's common quote currency. */
  minProfit: bigint;
  allowUnprofitable: false;
}

export type EvaluateProfitParams = AllowUnprofitableParams | ProfitCheckParams;

export interface ProfitEvaluation {
  ok: boolean;
  expectedProfit?: bigint;
  reason?: PendingSIPASweepReason;
}

/**
 * Decide whether a sweep clears the operator's profit floor. Reward and gas cost are quote-currency values when the
 * profit check is enabled.
 */
export function evaluateProfit(params: EvaluateProfitParams): ProfitEvaluation {
  if (params.allowUnprofitable) {
    if (params.maxFeePerGasCap !== undefined && params.maxFeePerGas > params.maxFeePerGasCap) {
      return { ok: false, reason: 'gas_too_high' };
    }
    return { ok: true };
  }

  const expectedProfit = params.rewardValue - params.gasCostValue;
  if (params.maxFeePerGasCap !== undefined && params.maxFeePerGas > params.maxFeePerGasCap) {
    return { ok: false, expectedProfit, reason: 'gas_too_high' };
  }
  if (expectedProfit < params.minProfit) {
    return { ok: false, expectedProfit, reason: 'unprofitable' };
  }
  return { ok: true, expectedProfit };
}
