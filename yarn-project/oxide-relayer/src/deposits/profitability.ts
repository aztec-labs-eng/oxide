// Deposit-sweep profitability. The reward is the sender-funded fee read from the SIPA's own fee store plus the
// deposit subsidy manager's gas-priced top-up, both quoted on-chain immediately before submission.
import type { EthAddress } from '@aztec/aztec.js/addresses';
import type { ViemPublicClient } from '@aztec/ethereum/types';

import { DepositFeeStoreAbi, DepositSubsidyManagerContract } from '@oxide/l1-contracts';

import type { PendingSIPASweepReason } from '../state/types.js';

export interface DepositRewardDeps {
  publicClient: ViemPublicClient;
  portal: EthAddress;
  /** Unset when no deposit subsidy manager funds the sweep. */
  depositSubsidyManager?: EthAddress;
}

export interface DepositRewardTokens {
  /** Token sent to the SIPA. The subsidy is quoted on it so the manager can price the swap gas its route carries. */
  sentToken: EthAddress;
  /** The Portal underlying. The fee is charged on the post-swap amount, and the whole reward is paid in it. */
  portalToken: EthAddress;
}

/**
 * Reward a sweep would pay the relayer, denominated in the Portal underlying. The fee comes from the SIPA's own store
 * — third-party stores can serve a different value than the canonical constant — and the subsidy from the configured
 * manager.
 */
export async function estimateDepositReward(
  deps: DepositRewardDeps,
  tokens: DepositRewardTokens,
  depositFeeStore: EthAddress,
): Promise<bigint> {
  const fee = await deps.publicClient.readContract({
    address: depositFeeStore.toString(),
    abi: DepositFeeStoreAbi,
    functionName: 'depositFee',
    args: [tokens.portalToken.toString()],
  });

  let subsidy = 0n;
  if (deps.depositSubsidyManager) {
    const manager = new DepositSubsidyManagerContract(deps.publicClient, deps.depositSubsidyManager);
    subsidy = await manager.depositSubsidy(deps.portal, tokens.sentToken, fee);
  }

  return fee + subsidy;
}

interface BaseEvaluateProfitParams {
  maxFeePerGas: bigint;
  /** Optional ceiling on `maxFeePerGas`. */
  maxFeePerGasCap?: bigint;
}

interface AllowUnprofitableParams extends BaseEvaluateProfitParams {
  /** Bypass the profit check entirely (test deployment envs, incident response). */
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

interface ProfitAwareFeeCapParams {
  /** Sweep reward converted to the oracle's common quote currency, quoted at the current block. */
  rewardValue: bigint;
  /** Minimum acceptable profit in the oracle's common quote currency. */
  minProfit: bigint;
  /** Gas units the sweep is expected to consume. */
  gasLimit: bigint;
  /** Quote-currency value of one wei of the native gas token (the oracle's per-wei native-token price). */
  nativeUnitPrice: bigint;
  networkMaxFeePerGas: bigint;
  maxFeePerGasCap?: bigint;
}

/**
 * The highest `maxFeePerGas` a sweep can afford and still clear `minProfit`, based on the reward already quoted at
 * the current block.
 *
 * Floor at `networkMaxFeePerGas` as minimum needed for inclusion.
 */
export function computeProfitAwareMaxFeePerGas(params: ProfitAwareFeeCapParams): bigint {
  const { rewardValue, minProfit, gasLimit, nativeUnitPrice, networkMaxFeePerGas, maxFeePerGasCap } = params;
  if (gasLimit <= 0n || nativeUnitPrice <= 0n) {
    return networkMaxFeePerGas;
  }

  const affordableValue = rewardValue - minProfit;
  if (affordableValue <= 0n) {
    return networkMaxFeePerGas;
  }

  const feeCeiling = affordableValue / nativeUnitPrice / gasLimit;
  const capped = maxFeePerGasCap === undefined || feeCeiling < maxFeePerGasCap ? feeCeiling : maxFeePerGasCap;
  return capped > networkMaxFeePerGas ? capped : networkMaxFeePerGas;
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
