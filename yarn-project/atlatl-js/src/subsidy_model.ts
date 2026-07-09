import { RewardContext } from '@oxide/l1-contracts/pool.js';

/**
 * Pluggable subsidy economics the generic batcher delegates to.
 * A model instance is bound to one rail (processor withdrawals or prover claims).
 */
export interface SubsidyModel {
  quoteBatch(contexts: RewardContext[], inputs: QuoteInputs): BatchQuote | Promise<BatchQuote>;
}

export interface QuoteInputs {
  /** Effective gas price (wei) the batch tx will pay; the model clamps it to the manager's ceiling. */
  gasPriceWei: bigint;
  /** Current L1 basefee (wei/gas). A model may reimburse basefee in full and cap only the priority fee. */
  baseFeeWei: bigint;
  /** Whether the batch runs through the best-effort (`…AllowingSkip`) Pool entrypoint vs the strict one. */
  allowingSkip: boolean;
}

export interface BatchQuote {
  /** The subsidy manager's own gas: its per-op quote work + settlement calls. */
  subsidyManagerGas: bigint;
  /** Subsidy the manager would pay for this batch, in the portal token. */
  subsidy: bigint;
}
