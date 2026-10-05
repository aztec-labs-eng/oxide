import { weiToUSD } from './eth_usd_price_feed.js';

// Gas to call Rollup.submitEpochRootProof with a real proof.
// Measured in aztec-packages/end-to-end/src/e2e_prover/full.test.ts with a real proof.
// const ROLLUP__SUBMIT_EPOCH_ROOT_PROOF_GAS = 575_113n;
// Overhead the FirstProverProofSubmitter adds around the proof for first-prover capture.
// Measured in l1-contracts test/periphery/FirstProverProofSubmitter.gas.t.sol.
// const FIRST_PROVER_PROOF_SUBMITTER__CAPTURE_OVERHEAD_GAS = 57_558n;

// Gas to submit through the FirstProverProofSubmitter:
// ROLLUP__SUBMIT_EPOCH_ROOT_PROOF_GAS + FIRST_PROVER_PROOF_SUBMITTER__CAPTURE_OVERHEAD_GAS
export const ROLLUP__SUBMIT_EPOCH_PROOF_GAS = 640_000n; // 632_671n

export const EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT = 0n;
export const EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT_MARGIN_BPS = 0n;

// Off-chain proving cost per checkpoint, in the price oracle's common quote currency.
export const EARLY_SUBMIT_POLICY__PROVING_COST_PER_CHECKPOINT = 0n;

export const BPS_DENOMINATOR = 10_000n;

/** The relayer's terms for an early (partial-epoch) proof. All values are in the price oracle's quote currency. */
export interface PartialEpochProofTerms {
  minEpochProfit: bigint;
  minEpochProfitMarginBps: bigint;
  provingCostPerCheckpoint: bigint;
}

export interface PartialEpochProofProfitInput extends PartialEpochProofTerms {
  /** Prover tips plus prover subsidy of the claims the proof captures. */
  rewardValue: bigint;
  /** Cost of the proof submission gas. */
  gasCostValue: bigint;
  /** Number of checkpoints the proof covers. */
  checkpointCount: bigint;
}

export interface PartialEpochProofProfit {
  /** rewardValue − gasCostValue − provingCostValue. */
  profit: bigint;
  provingCostValue: bigint;
  /** True when the profit meets both the absolute floor and the margin floor. */
  profitable: boolean;
}

/** The relayer's rule for an early proof: submit only when the profit meets both floors in the terms. */
export function computePartialEpochProofProfit(input: PartialEpochProofProfitInput): PartialEpochProofProfit {
  const provingCostValue = input.provingCostPerCheckpoint * input.checkpointCount;
  const profit = input.rewardValue - input.gasCostValue - provingCostValue;
  const profitable =
    profit >= input.minEpochProfit && profit * BPS_DENOMINATOR >= input.rewardValue * input.minEpochProfitMarginBps;
  return { profit, provingCostValue, profitable };
}

export interface ProverTipQuoteInput extends Partial<PartialEpochProofTerms> {
  /** The per-gas price the proof submission is expected to pay. */
  gasPriceWei: bigint;
  /** ETH/USD feed answer, scaled by `10**ETH_USD_FEED_DECIMALS`. */
  usdPerEth: bigint;
  /** The prover subsidy's quote for one claim. */
  subsidyForOneClaim: bigint;
  /** Number of checkpoints the proof covers. The relayer default proving cost is 0, so then it has no effect. */
  checkpointCount: bigint;
  /** Default to {@link ROLLUP__SUBMIT_EPOCH_PROOF_GAS}. */
  rollupSubmitEpochProofGas?: bigint;
}

/**
 * The smallest prover tip that makes the relayer submit an early proof for one withdrawal, when it is the only claim
 * the proof captures. The tip is in the 18-decimal units of the portal's underlying token. The relayer values the
 * underlying at par with USD, so this quote does the same. Terms that are not given default to the relayer defaults.
 *
 * Throws when the margin is 100% or more: then no tip meets the rule.
 */
export function quoteProverTip(input: ProverTipQuoteInput): bigint {
  const minEpochProfit = input.minEpochProfit ?? EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT;
  const marginBps = input.minEpochProfitMarginBps ?? EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT_MARGIN_BPS;
  const provingCostPerCheckpoint = input.provingCostPerCheckpoint ?? EARLY_SUBMIT_POLICY__PROVING_COST_PER_CHECKPOINT;
  const gas = input.rollupSubmitEpochProofGas ?? ROLLUP__SUBMIT_EPOCH_PROOF_GAS;
  if (marginBps >= BPS_DENOMINATOR) {
    throw new Error(`no prover tip meets a min epoch profit margin of ${marginBps} bps`);
  }

  const cost = weiToUSD(gas * input.gasPriceWei, input.usdPerEth) + provingCostPerCheckpoint * input.checkpointCount;
  // The margin rule `(reward − cost) * BPS_DENOMINATOR >= reward * marginBps` solves to
  // `reward >= cost * BPS_DENOMINATOR / (BPS_DENOMINATOR − marginBps)`.
  const marginDenominator = BPS_DENOMINATOR - marginBps;
  const minRewardForMargin = cost > 0n ? (cost * BPS_DENOMINATOR + marginDenominator - 1n) / marginDenominator : 0n;
  const minReward = maxBigInt(cost + minEpochProfit, minRewardForMargin);
  return maxBigInt(0n, minReward - input.subsidyForOneClaim);
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
