import { RewardContext } from '@oxide/l1-contracts/pool.js';

/**
 * Pluggable subsidy economics the generic batcher delegates to.
 * A model instance is bound to one rail (processor withdrawals or prover claims).
 */
export interface SubsidyModel {
  quoteBatch(contexts: RewardContext[], inputs: QuoteInputs): BatchQuote | Promise<BatchQuote>;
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
