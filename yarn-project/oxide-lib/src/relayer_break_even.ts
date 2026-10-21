import { MAX_PRIORITY_FEE_WEI } from './oxide_constants.gen.js';

const WEI_PER_ETH = 10n ** 18n;

/**
 * Percentage by which the relayer's fee ceiling allows the latest base fee to increase before inclusion. One block can
 * raise the base fee by at most 12.5%, so 100% covers about six rising blocks.
 */
export const MAX_FEE_HEADROOM_PERCENT = 100n;

/** The prices that convert gas to the payout token. The relayer pays the base fee plus its priority fee per gas. */
export interface RelayerGasPrices {
  /** Payout-token base units per ETH, as the subsidy contracts compute it from the ETH/USD feed. */
  tokenWeiPerEth: bigint;
  /** The estimated priority fee. The relayer caps it at `MAX_PRIORITY_FEE_WEI`. */
  priorityFeeWei: bigint;
  /**
   * The `OperationExecutor` has the legacy `execute`, which checks only `minPayout`. Then the relayer requires the gas
   * at its fee ceiling: the base fee plus `MAX_FEE_HEADROOM_PERCENT`, plus the priority fee.
   */
  legacyExecutor: boolean;
}

/** A `PlainWithdrawalSubsidy` flow: its `modeledTxGas`, its `$flowPricing`, the subsidy balance, and the user's tip. */
export interface WithdrawalBreakEvenInput extends RelayerGasPrices {
  modeledTxGas: bigint;
  startPriceWei: bigint;
  maxSubsidy: bigint;
  subsidyBalance: bigint;
  relayerTip: bigint;
}

/** A `DepositSubsidy` sweep: its priced gas, its `$depositConfig` values, the subsidy balance, and the SIPA's sweep tip. */
export interface DepositBreakEvenInput extends RelayerGasPrices {
  sweepGas: bigint;
  sweepTip: bigint;
  minFee: bigint;
  approximateMinProfit: bigint;
  maxSubsidy: bigint;
  subsidyBalance: bigint;
}

/**
 * The highest base fee, in wei, at which the tip plus the subsidy pays the relayer's gas, if the relayer uses
 * `modeledTxGas`. Above the start price, the subsidy grows with the gas price that the transaction pays, until its cap.
 * Zero when the payout does not cover the priority fee. The result ignores the contract rounding, so at that fee the
 * payout can be 1 token base unit less than the gas cost.
 */
export function withdrawalBreakEvenBaseFee(input: WithdrawalBreakEvenInput): bigint {
  const { modeledTxGas: gas, relayerTip: tip } = input;
  const slack = gasPriceOf(tip, gas, input) - input.startPriceWei;
  return breakEvenBaseFee({ gas, tip, subsidy: minOf(input.maxSubsidy, input.subsidyBalance), slack }, input);
}

/**
 * The highest base fee, in wei, at which the sweep tip plus the subsidy pays the relayer's gas, if the relayer uses the
 * priced `sweepGas`. The subsidy pays that gas at the base fee plus the minimum profit, until its cap. A tip below
 * `minFee` gets no subsidy. Zero when the payout does not cover the priority fee. The result ignores the contract
 * rounding, so at that fee the payout can be 1 token base unit less than the gas cost.
 */
export function depositBreakEvenBaseFee(input: DepositBreakEvenInput): bigint {
  const { sweepGas: gas, sweepTip: tip } = input;
  const subsidy = tip >= input.minFee ? minOf(input.maxSubsidy, input.subsidyBalance) : 0n;
  const slack = gasPriceOf(input.approximateMinProfit, gas, input) - priorityFee(input);
  return breakEvenBaseFee({ gas, tip, subsidy, slack }, input);
}

/**
 * The payout is the tip plus the uncapped subsidy, but at least the tip and at most the tip plus `subsidy`. `slack` is
 * the gas price, in wei, by which the tip plus the uncapped subsidy exceeds the gas cost at a zero base fee.
 */
interface Payout {
  gas: bigint;
  tip: bigint;
  subsidy: bigint;
  slack: bigint;
}

function breakEvenBaseFee(payout: Payout, prices: RelayerGasPrices): bigint {
  const tipOnly = baseFeeFor(payout.tip, payout.gas, prices);
  const capped = baseFeeFor(payout.tip + payout.subsidy, payout.gas, prices);
  const result = minOf(maxOf(uncappedLimit(payout.slack, capped, prices), tipOnly), capped);
  return maxOf(result, 0n);
}

function uncappedLimit(slack: bigint, capped: bigint, prices: RelayerGasPrices): bigint {
  if (!prices.legacyExecutor) {
    return slack >= 0n ? capped : 0n;
  }
  return maxOf((slack * 100n) / MAX_FEE_HEADROOM_PERCENT, 0n);
}

function baseFeeFor(amount: bigint, gas: bigint, prices: RelayerGasPrices): bigint {
  const percent = prices.legacyExecutor ? 100n + MAX_FEE_HEADROOM_PERCENT : 100n;
  return ((gasPriceOf(amount, gas, prices) - priorityFee(prices)) * 100n) / percent;
}

function gasPriceOf(amount: bigint, gas: bigint, prices: RelayerGasPrices): bigint {
  return (amount * WEI_PER_ETH) / (gas * prices.tokenWeiPerEth);
}

function priorityFee(prices: RelayerGasPrices): bigint {
  return minOf(prices.priorityFeeWei, MAX_PRIORITY_FEE_WEI);
}

function minOf(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function maxOf(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
