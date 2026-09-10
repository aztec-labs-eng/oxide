// Deposit-sweep profitability. The reward is the sender-funded fee the SIPA's own implementation pins plus the
// subsidy the manager would pay, both quoted on-chain immediately before submission.
//
// The subsidy is metered: `sweepForSubsidy` clocks the sweep and prices what it reads, capped at the intent's
// ceiling. So there is no figure to derive off-chain — the quote is whatever running the sweep produces, and
// simulating the exact call is how it is read. The residual error is one-sided: state warmed between the simulation
// and inclusion makes the sweep meter lower and pay less, never more, so the quote is an upper bound and the
// configured `minProfit` is the margin that absorbs the gap.
import type { EthAddress } from '@aztec/aztec.js/addresses';
import type { ViemPublicClient } from '@aztec/ethereum/types';

import { SIPAAbi } from '@oxide/l1-contracts';

import { type Hex, decodeAbiParameters, decodeFunctionResult, maxUint256, multicall3Abi } from 'viem';

import type { PendingSIPASweepReason } from '../state/types.js';
import type { SweepCall } from './sweep_calldata.js';

export interface DepositRewardDeps {
  publicClient: ViemPublicClient;
}

export interface DepositRewardParams {
  /** The SIPA being swept. Only identifies the target — it may not be deployed yet, so nothing is read off it. */
  sipa: EthAddress;
  /** The blessed implementation the clone proxies. The fee is one of its immutables, so it reads the same whether
   *  or not the clone exists yet — which a counterfactual SIPA needs, since a deploy+sweep batch quotes before the
   *  clone has any code. */
  implementation: EthAddress;
  /** The exact call the sweep will be submitted as, simulated here to read the subsidy out of it. */
  sweep: SweepCall;
  /** Account the simulation runs as, so it matches the transaction that will be sent. */
  sender: EthAddress;
  /** Price the simulation runs at. The quote pays for gas above a floor, so an unpriced call quotes zero. */
  gasPriceWei: bigint;
}

/** Index of the sweep inside the deploy+sweep batch a not-yet-deployed SIPA is submitted through. */
const BATCHED_SWEEP_INDEX = 1;

/**
 * Reward a sweep would pay the relayer, denominated in the Portal underlying: the fee plus the subsidy.
 *
 * The subsidy is the gas the sweep meters, capped at its intent's ceiling and then clipped by the fee floor, the
 * price feed, the configured max and the budget on hand. Simulating the exact call that will be submitted and
 * reading the subsidy it returns is what carries all of that, rather than re-deriving a figure that would have to
 * track every one.
 */
export async function estimateDepositReward(deps: DepositRewardDeps, params: DepositRewardParams): Promise<bigint> {
  const fee = await deps.publicClient.readContract({
    address: params.implementation.toString(),
    abi: SIPAAbi,
    functionName: 'depositFee',
  });

  return fee + (await simulateSweepSubsidy(deps.publicClient, params.sweep, params.sender, params.gasPriceWei));
}

/**
 * Run `sweep` as `sender` would and return the subsidy it draws.
 *
 * Priced, because the quote pays for gas at the transaction's price less a floor: at a zero gas price it quotes
 * zero and the payout branch is never taken. The balance override keeps the priced call from being capped by what
 * the sender happens to hold.
 *
 * No gas cap is set on the simulation. The manager measures what the sweep consumed, not what the call was handed,
 * so a simulation run with room to spare meters what the submitted transaction will.
 */
export async function simulateSweepSubsidy(
  publicClient: ViemPublicClient,
  sweep: SweepCall,
  sender: EthAddress,
  gasPriceWei: bigint,
): Promise<bigint> {
  const { data } = await publicClient.call({
    account: sender.toString(),
    to: sweep.to,
    data: sweep.data,
    gasPrice: gasPriceWei,
    stateOverride: [{ address: sender.toString(), balance: maxUint256 }],
  });
  if (data === undefined) {
    throw new Error('sweep simulation returned no data');
  }
  return decodeSweepSubsidy(data, sweep.batched);
}

/** The subsidy word out of a simulated sweep, unwrapping the Multicall3 batch an undeployed SIPA is swept through. */
export function decodeSweepSubsidy(data: Hex, batched: boolean): bigint {
  if (!batched) {
    return decodeAbiParameters([{ type: 'uint256' }], data)[0];
  }
  const results = decodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', data });
  const swept = results[BATCHED_SWEEP_INDEX];
  if (swept === undefined || !swept.success) {
    throw new Error('sweep leg of the deploy+sweep batch did not succeed in simulation');
  }
  return decodeAbiParameters([{ type: 'uint256' }], swept.returnData)[0];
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
 * the current block. The gas the sweep meters does not move with the price it is submitted at, so a reward quoted
 * once extrapolates across the fee range.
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
