import { RewardContext } from '@oxide/l1-contracts/pool.js';

/**
 * Pluggable subsidy economics the generic batcher delegates to.
 * A model instance is bound to one rail (processor withdrawals or prover claims).
 */
export interface SubsidyModel {
  quoteBatch(contexts: RewardContext[], inputs: QuoteInputs): BatchQuote | Promise<BatchQuote>;
  /**
   * The highest `tx.gasprice` (wei) the model still reimburses gas cost at, if it enforces one. Quoting and
   * broadcasting up to this price is safe: reimbursement tracks cost in lockstep below it, so profit is unaffected
   * by where in that range the tx actually lands. Undefined means the model has no such ceiling.
   */
  getMaxGasPriceWei?(): Promise<bigint | undefined>;
  /**
   * The highest priority fee (wei) the model reimburses, if it caps one. Any tip bid above this is pure unreimbursed
   * cost, so senders should clamp their tip to it. Undefined means the model has no such cap.
   */
  getMaxPriorityFeeWei?(): Promise<bigint | undefined>;
}

export interface QuoteInputs {
  /** The per-gas price (wei) the batch tx will submit at. */
  gasPriceWei: bigint;
  /**
   * Processor rail only: whether the batch runs through the best-effort (`…AllowingSkip`) Pool entrypoint vs the
   * strict one. The prover rail has a single entrypoint and ignores this.
   */
  allowingSkip?: boolean;
}

export interface BatchQuote {
  /** Subsidy the manager would pay for this batch, in the portal token. */
  subsidy: bigint;
}

/**
 * The gas price to quote a batch at, and to pin for its broadcast: at least the network's current estimate (needed
 * for inclusion right now), raised to the subsidy model's own reimbursement ceiling when one is known. Never drops
 * below the network estimate, since that is already the minimum needed for inclusion right now.
 */
export function computeSafeGasPriceWei(params: { networkGasPriceWei: bigint; maxGasPriceWei?: bigint }): bigint {
  const { networkGasPriceWei, maxGasPriceWei } = params;
  return maxGasPriceWei !== undefined && maxGasPriceWei > networkGasPriceWei ? maxGasPriceWei : networkGasPriceWei;
}
