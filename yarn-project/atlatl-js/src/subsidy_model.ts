import { RewardContext } from '@oxide/l1-contracts/pool.js';

/**
 * Pluggable subsidy economics the generic batcher delegates to.
 * A model instance is bound to one operation type (withdrawals or prover claims).
 */
export interface SubsidyModel {
  /**
   * Predict what a batch would be paid, for a batch that cannot be simulated yet. Where the batch CAN be
   * simulated, simulate the Pool call instead: it returns the manager's own quote, computed from the gas the
   * Pool really measured, so it needs no gas estimate and cannot drift from the on-chain result.
   */
  quoteBatch(contexts: RewardContext[], inputs: QuoteInputs): BatchQuote | Promise<BatchQuote>;
}

export interface QuoteInputs {
  /** The per-gas price (wei) the batch tx is expected to pay. The quote is priced against it. */
  effectiveGasPriceWei: bigint;
  /**
   * Estimated execution gas of the batch — what the Pool would measure with `gasleft()`. The manager adds the
   * intrinsic gas, the calldata, and the settlement tail itself. Over-estimating here only over-predicts the
   * subsidy off-chain; the on-chain payout is always computed from the real measurement.
   */
  measuredGasUsed: bigint;
}

export interface BatchQuote {
  /** Subsidy the manager would pay for this batch, in the portal token. */
  subsidy: bigint;
}
