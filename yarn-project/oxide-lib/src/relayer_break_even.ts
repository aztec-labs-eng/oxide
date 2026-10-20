import { MAX_PRIORITY_FEE_WEI } from './oxide_constants.gen.js';

const WEI_PER_ETH = 10n ** 18n;

/** The prices that convert gas to the payout token. The relayer pays the base fee plus its priority fee per gas. */
export interface RelayerGasPrices {
  /** Payout-token base units per ETH, as the subsidy contracts compute it from the ETH/USD feed. */
  tokenWeiPerEth: bigint;
  /** The estimated priority fee. The relayer caps it at `MAX_PRIORITY_FEE_WEI`. */
  priorityFeeWei: bigint;
}

/** A `PlainWithdrawalSubsidy` flow: its `modeledTxGas`, its `$flowPricing`, the pot, and the tip from the user. */
export interface WithdrawalBreakEvenInput extends RelayerGasPrices {
  modeledTxGas: bigint;
  startPriceWei: bigint;
  maxSubsidy: bigint;
  subsidyBalance: bigint;
  relayerTip: bigint;
}

/** A `DepositSubsidy` sweep: its priced gas, its `$depositConfig` values, the pot, and the sweep tip of the SIPA. */
export interface DepositBreakEvenInput extends RelayerGasPrices {
  sweepGas: bigint;
  sweepTip: bigint;
  minFee: bigint;
  approximateMinProfit: bigint;
  maxSubsidy: bigint;
  subsidyBalance: bigint;
}

/**
 * The highest base fee, in wei, at which the tip plus the subsidy pays the relayer's gas for `modeledTxGas`. Above the
 * start price, the subsidy grows with the gas price at the same rate as the gas cost, so it only adds its cap when the
 * tip covers the gas below the start price. Zero when the payout does not cover the priority fee.
 */
export function withdrawalBreakEvenBaseFee(input: WithdrawalBreakEvenInput): bigint {
  const { modeledTxGas, startPriceWei, relayerTip, tokenWeiPerEth } = input;
  const covered = relayerTip * WEI_PER_ETH >= modeledTxGas * startPriceWei * tokenWeiPerEth;
  const subsidy = covered ? minOf(input.maxSubsidy, input.subsidyBalance) : 0n;
  return breakEvenBaseFee(relayerTip + subsidy, modeledTxGas, input);
}

/**
 * The highest base fee, in wei, at which the sweep tip plus the subsidy pays the relayer's gas for `sweepGas`. The
 * subsidy pays the gas at the base fee plus the minimum profit, so it only adds its cap when that profit covers the
 * priority fee. A tip below `minFee` gets no subsidy. Zero when the payout does not cover the priority fee.
 */
export function depositBreakEvenBaseFee(input: DepositBreakEvenInput): bigint {
  const { sweepGas, sweepTip, tokenWeiPerEth } = input;
  const covered =
    sweepTip >= input.minFee &&
    input.approximateMinProfit * WEI_PER_ETH >= sweepGas * priorityFee(input) * tokenWeiPerEth;
  const subsidy = covered ? minOf(input.maxSubsidy, input.subsidyBalance) : 0n;
  return breakEvenBaseFee(sweepTip + subsidy, sweepGas, input);
}

function breakEvenBaseFee(payout: bigint, gas: bigint, prices: RelayerGasPrices): bigint {
  const gasPrice = (payout * WEI_PER_ETH) / (gas * prices.tokenWeiPerEth);
  const priority = priorityFee(prices);
  return gasPrice > priority ? gasPrice - priority : 0n;
}

function priorityFee(prices: RelayerGasPrices): bigint {
  return minOf(prices.priorityFeeWei, MAX_PRIORITY_FEE_WEI);
}

function minOf(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}
