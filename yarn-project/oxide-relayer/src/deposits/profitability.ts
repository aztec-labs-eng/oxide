// Deposit-sweep profitability. The reward is the sender-funded fee read from the SIPA's own fee store plus the
// SubsidyManager's gas-priced top-up, both quoted on-chain immediately before submission.
import type { EthAddress } from '@aztec/aztec.js/addresses';
import type { ViemPublicClient } from '@aztec/ethereum/types';

import { DepositFeeStoreAbi, SubsidyManagerContract } from '@oxide/l1-contracts';

import type { PendingSIPASweepReason } from '../state/types.js';

export interface DepositRewardDeps {
  publicClient: ViemPublicClient;
  /** OxidePortal the Pool quotes the deposit subsidy against. */
  portal: EthAddress;
  /** Unset → subsidy 0 (read-only runs simulate without a manager). */
  subsidyManager?: EthAddress;
}

/** Reward a sweep would pay the relayer, denominated in the swept token. */
export interface DepositReward {
  token: EthAddress;
  fee: bigint;
  subsidy: bigint;
  reward: bigint;
}

/**
 * Reward for sweeping `token` from a SIPA pinned to `depositFeeStore`. The fee comes from that store — third-party
 * stores can serve a different value than the canonical constant — and the subsidy from the configured manager.
 */
export async function estimateDepositReward(
  deps: DepositRewardDeps,
  token: EthAddress,
  depositFeeStore: EthAddress,
): Promise<DepositReward> {
  const fee = await deps.publicClient.readContract({
    address: depositFeeStore.toString(),
    abi: DepositFeeStoreAbi,
    functionName: 'depositFee',
    args: [token.toString()],
  });

  let subsidy = 0n;
  if (deps.subsidyManager) {
    const manager = new SubsidyManagerContract(deps.publicClient, deps.subsidyManager);
    subsidy = await manager.depositSubsidy(deps.portal, token, fee);
  }

  return { token, fee, subsidy, reward: fee + subsidy };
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
