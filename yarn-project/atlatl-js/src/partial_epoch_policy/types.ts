export type { ObservedTx, PortalContext } from '../types.js';

export type {
  PartialProofDecision,
  PartialProofPolicy,
  PartialProofPolicyInput,
} from '../partial_epoch_publisher/types.js';

export type {
  ProverClaimResult,
  ProverClaimDiscoveryPortalAdaptor,
  ClaimPolicy,
  ProverPortalConfig,
  SubsidyModel,
  DiscoveredClaim,
} from '../prover_claim_lib/index.js';

export interface EarlySubmitPolicy {
  // Accrued uncovered prover tips, in portal token base units, at which a partial proof is published. The
  // operator folds off-chain proving cost and typical claim gas into this static threshold.
  // Default to config.EARLY_SUBMIT_POLICY__MIN_EPOCH_REWARD.
  minEpochReward: bigint;
}
