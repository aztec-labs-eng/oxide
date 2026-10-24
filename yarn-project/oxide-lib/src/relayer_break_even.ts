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

/** A `WithdrawalSubsidy` flow: its `modeledTxGas`, its `$flowPricing`, the subsidy balance, and the base fee. */
export interface WithdrawalMinTipInput extends RelayerGasPrices {
  modeledTxGas: bigint;
  startPriceWei: bigint;
  maxSubsidy: bigint;
  subsidyBalance: bigint;
  baseFeeWei: bigint;
}

/**
 * The lowest relayer tip, in token base units, at which the tip plus the subsidy pays the relayer's gas at `baseFeeWei`,
 * if the relayer uses `modeledTxGas`. The subsidy and the gas cost use the contract rounding. The user sets the tip of
 * each withdrawal, so the relayer pays the gas of an operation whose tip is at or above this value.
 */
export function withdrawalMinTip(input: WithdrawalMinTipInput): bigint {
  const { modeledTxGas: gas, baseFeeWei } = input;
  const gasPrice = baseFeeWei + priorityFee(input);
  const subsidy =
    gasPrice <= input.startPriceWei
      ? 0n
      : minOf(tokenAmountOf(gas, gasPrice - input.startPriceWei, input), input.maxSubsidy, input.subsidyBalance);
  const ceiling = input.legacyExecutor ? (baseFeeWei * (100n + MAX_FEE_HEADROOM_PERCENT)) / 100n : baseFeeWei;
  const cost = tokenAmountOf(gas, ceiling + priorityFee(input), input, WEI_PER_ETH - 1n);
  return maxOf(cost - subsidy, 0n);
}

function tokenAmountOf(gas: bigint, gasPrice: bigint, prices: RelayerGasPrices, roundUp = 0n): bigint {
  return (gas * gasPrice * prices.tokenWeiPerEth + roundUp) / WEI_PER_ETH;
}

function priorityFee(prices: RelayerGasPrices): bigint {
  return minOf(prices.priorityFeeWei, MAX_PRIORITY_FEE_WEI);
}

function minOf(...values: bigint[]): bigint {
  return values.reduce((a, b) => (a < b ? a : b));
}

function maxOf(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
