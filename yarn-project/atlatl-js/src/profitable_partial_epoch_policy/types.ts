export type { ObservedTx, PortalContext } from '../types.js';

export type {
  PartialProofDecision,
  PartialProofPolicy,
  PartialProofPolicyInput,
} from '../partial_epoch_proof_starter/types.js';

export { CachedUnitPriceOracle } from '../price_oracle/index.js';
export type { PriceOracle, CachedUnitPriceOracleOptions } from '../price_oracle/index.js';

export type {
  ProverClaimResult,
  ProverClaimDiscoveryPortalAdaptor,
  ClaimPolicy,
  ProverPortalConfig,
  SubsidyModel,
  DiscoveredClaim,
} from '../prover_claim_lib/index.js';

export interface EarlySubmitPolicy {
  // Minimum profit of a partial epoch in the oracle's common quote currency.
  // Default to config.EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT.
  minEpochProfit: bigint;
  // Minimum partial-epoch profit margin in basis points, measured against reward value.
  // Default to config.EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT_MARGIN_BPS.
  minEpochProfitMarginBps: bigint;
  // Off-chain proving cost per checkpoint, in the oracle's common quote currency.
  // Default to config.EARLY_SUBMIT_POLICY__PROVING_COST_PER_CHECKPOINT.
  provingCostPerCheckpoint: bigint;
}

/** Aggregate profit of claiming every prover-tipped message across a fed range of checkpoints, in
 *  the price oracle's common quote currency. */
export interface ProverProfitEstimate {
  // Net profit: total reward value − total gas cost value − proving cost value.
  profit: bigint;
  // Prover tips + subsidy across all claims, valued in the common quote currency.
  rewardValue: bigint;
  // Cost of the prover-claim gas, valued in the common quote currency.
  gasCostValue: bigint;
  // Off-chain proving cost: per-checkpoint cost times the proven prefix length, in the common quote currency.
  provingCostValue: bigint;
  // Total prover-claim gas units across all portals.
  gas: bigint;
  // Number of claimable and profitable messages found.
  claimCount: number;
}
