import { RewardContext } from '@oxide/l1-contracts/pool.js';

/**
 * Pluggable subsidy economics the generic batcher delegates to.
 * A model instance is bound to one rail (processor withdrawals or prover claims).
 */
export interface SubsidyModel {
  quoteBatch(contexts: RewardContext[], inputs: QuoteInputs): BatchQuote | Promise<BatchQuote>;
}

export interface QuoteInputs {
  /** The per-gas price (wei) the batch tx is expected to pay. The quote is priced against it. */
  effectiveGasPriceWei: bigint;
}

export interface BatchQuote {
  /** Subsidy the manager would pay for this batch, in the portal token. */
  subsidy: bigint;
}
