import { RewardContext } from '@oxide/l1-contracts/pool.js';

/**
 * Pluggable subsidy economics the generic batcher delegates to.
 * A model instance is bound to one rail (processor withdrawals or prover claims).
 */
export interface SubsidyModel {
  quoteBatch(contexts: RewardContext[], inputs: QuoteInputs): BatchQuote | Promise<BatchQuote>;
  /**
   * The highest priority fee (wei) the model reimburses, if it caps one. Any tip bid above this is pure unreimbursed
   * cost, so senders should clamp their tip to it. Undefined means the model has no such cap.
   */
  getMaxPriorityFeeWei?(): Promise<bigint | undefined>;
}

export interface QuoteInputs {
  /** The per-gas price (wei) the batch tx will submit at. */
  gasPriceWei: bigint;
}

export interface BatchQuote {
  /** Subsidy the manager would pay for this batch, in the portal token. */
  subsidy: bigint;
}
