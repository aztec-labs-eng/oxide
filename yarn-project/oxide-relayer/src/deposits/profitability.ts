// Deposit-sweep profitability. The deposit pool is currently a bare forwarder that pays no tip or subsidy, so the
// reward is `0`: a sweep is submitted only under the operator's `allowUnprofitable` override. Reward
// estimation is the single place that changes once the pool charges a tip/fee and draws subsidy.
import type { EthAddress } from '@aztec/aztec.js/addresses';

import type { PendingSIPASweepReason } from '../state/types.js';

/** Reward a sweep would pay the relayer, denominated in the swept token. */
export interface DepositReward {
  token: EthAddress;
  reward: bigint;
}

/**
 * Reward for sweeping `token`.
 */
export function estimateDepositReward(token: EthAddress): DepositReward {
  return { token, reward: 0n };
}

export interface EvaluateProfitParams {
  reward: bigint;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  /** Minimum acceptable profit; the sweep is submitted only when `expectedProfit >= minProfit`. */
  minProfit: bigint;
  /** Bypass the profit check entirely (test-envs, incident response). */
  allowUnprofitable: boolean;
  /** Optional ceiling on `maxFeePerGas`. */
  maxFeePerGasCap?: bigint;
}

export interface ProfitEvaluation {
  ok: boolean;
  expectedProfit: bigint;
  reason?: PendingSIPASweepReason;
}

/**
 * Decide whether a sweep clears the operator's profit floor.
 */
export function evaluateProfit(params: EvaluateProfitParams): ProfitEvaluation {
  const gasCost = params.gasLimit * params.maxFeePerGas;
  const expectedProfit = params.reward - gasCost;

  if (params.maxFeePerGasCap !== undefined && params.maxFeePerGas > params.maxFeePerGasCap) {
    return { ok: false, expectedProfit, reason: 'gas_too_high' };
  }
  if (params.allowUnprofitable) {
    return { ok: true, expectedProfit };
  }
  if (expectedProfit < params.minProfit) {
    return { ok: false, expectedProfit, reason: 'unprofitable' };
  }
  return { ok: true, expectedProfit };
}
