// Deposit-sweep profitability. The reward is the sender-funded fee read from the SIPA's own fee store plus the
// deposit subsidy manager's gas-priced top-up, both quoted on-chain immediately before submission.
import type { EthAddress } from '@aztec/aztec.js/addresses';
import type { ViemPublicClient } from '@aztec/ethereum/types';

import { DepositFeeStoreAbi, DepositSubsidyManagerContract, SIPAIntent } from '@oxide/l1-contracts';

import type { PendingSIPASweepReason } from '../state/types.js';

export interface DepositRewardDeps {
  publicClient: ViemPublicClient;
  portal: EthAddress;
  depositSubsidyManager: EthAddress;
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
 * manager, quoted at the intent the SIPA declares so the quote matches what the Pool will pay.
 */
export async function estimateDepositReward(
  deps: DepositRewardDeps,
  tokens: DepositRewardTokens,
  depositFeeStore: EthAddress,
  intent: SIPAIntent,
): Promise<bigint> {
  const fee = await deps.publicClient.readContract({
    address: depositFeeStore.toString(),
    abi: DepositFeeStoreAbi,
    functionName: 'depositFee',
    args: [tokens.portalToken.toString()],
  });

  const manager = new DepositSubsidyManagerContract(deps.publicClient, deps.depositSubsidyManager);
  const subsidy = await manager.depositSubsidy(deps.portal, tokens.sentToken, fee, intent);

  return fee + subsidy;
}

export interface EvaluateProfitParams {
  /** Sweep reward converted to the oracle's common quote currency. */
  rewardValue: bigint;
  /** Gas cost converted to the oracle's common quote currency. */
  gasCostValue: bigint;
  /** Minimum acceptable profit in the oracle's common quote currency. */
  minProfit: bigint;
}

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
  /** Value of one wei in the oracle's common quote currency, so a wei count divides out of a quoted value. */
  usdPerWei: bigint;
  networkMaxFeePerGas: bigint;
}

/**
 * The highest `maxFeePerGas` a sweep can afford and still clear `minProfit`, based on the reward already quoted at
 * the current block.
 *
 * Floor at `networkMaxFeePerGas` as minimum needed for inclusion.
 */
export function computeProfitAwareMaxFeePerGas(params: ProfitAwareFeeCapParams): bigint {
  const { rewardValue, minProfit, gasLimit, usdPerWei, networkMaxFeePerGas } = params;
  if (gasLimit <= 0n || usdPerWei <= 0n) {
    return networkMaxFeePerGas;
  }

  const affordableValue = rewardValue - minProfit;
  if (affordableValue <= 0n) {
    return networkMaxFeePerGas;
  }

  const feeCeiling = affordableValue / usdPerWei / gasLimit;
  return feeCeiling > networkMaxFeePerGas ? feeCeiling : networkMaxFeePerGas;
}

/**
 * Decide whether a sweep clears the operator's profit floor. Reward and gas cost are quote-currency values. A
 * relayer configured to submit regardless of profit does not call this at all.
 */
export function evaluateProfit(params: EvaluateProfitParams): ProfitEvaluation {
  const expectedProfit = params.rewardValue - params.gasCostValue;
  if (expectedProfit < params.minProfit) {
    return { ok: false, expectedProfit, reason: 'unprofitable' };
  }
  return { ok: true, expectedProfit };
}
