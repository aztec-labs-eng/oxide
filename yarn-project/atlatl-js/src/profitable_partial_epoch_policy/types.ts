import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';

import { RewardContext } from '@oxide/l1-contracts/pool.js';

import { Hex } from 'viem';

import { ObservedTx, PortalContext } from '../types.js';

export { ObservedTx, PortalContext } from '../types.js';

export { PartialProofDecision, PartialProofPolicy, PartialProofPolicyInput } from '../partial_epoch_publisher/types.js';

export { PriceOracle, CachedUnitPriceOracleOptions, CachedUnitPriceOracle } from '../price_oracle/index.js';

export interface ProverPoolGasModel {
  /** Per-batch pool gas. Defaults to config.POOL_GAS_MODEL__BASE_BATCH_GAS. */
  baseBatchGas: bigint;
  /** Per-claim pool gas. Defaults to config.POOL_GAS_MODEL__PER_CLAIM_GAS. */
  perClaimGas: bigint;
}

export interface ProverClaimResult {
  content: Fr;
  operationGas: bigint;
  operationSelector: Hex;
  proverTip: bigint;
  // If there are multiple messages with the same content in the tx, this should be set to the index of the message in
  // the tx's l2ToL1Msgs array.
  messageIndexInTx?: number;
}

export interface ProverPortalAdaptor {
  buildProverClaims(tx: ObservedTx, portal: PortalContext): ProverClaimResult[] | Promise<ProverClaimResult[]>;
}

export interface ProverPortalGasModel {
  // Gas cost of Portal.releaseFunds(...) call per batch.
  releaseFundsGas: bigint;
  // Gas cost of SubsidyManager.proverSubsidy(...) call per claim.
  subsidyGas: bigint;
  // Gas cost of SubsidyManager.releaseFunds(...) call per batch.
  subsideReleaseFundsGas: bigint;
}

export interface EarlySubmitPolicy {
  // Minimum profit of a partial epoch in the oracle's common quote currency.
  // Default to config.EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT.
  minEpochProfit: bigint;
  // Minimum partial-epoch profit margin in basis points, measured against reward value.
  // Default to config.EARLY_SUBMIT_POLICY__MIN_EPOCH_PROFIT_MARGIN_BPS.
  minEpochProfitMarginBps: bigint;
}

export interface ClaimPolicy {
  // Minimum profit of a single claim, in the oracle's common quote currency. A claim below this is excluded.
  // Default to config.CLAIM_POLICY__MIN_CLAIM_PROFIT.
  minClaimProfit: bigint;
  // Minimum per-claim profit margin in basis points, measured against reward value.
  // Default to config.CLAIM_POLICY__MIN_CLAIM_PROFIT_MARGIN_BPS.
  minClaimProfitMarginBps: bigint;
}

export interface ProverPortalConfig {
  context: PortalContext;
  adaptor: ProverPortalAdaptor;
  gasModel: ProverPortalGasModel;
  policy?: Partial<ClaimPolicy>;
}

export interface DiscoveredClaim {
  portalId: string;
  checkpointNumber: CheckpointNumber;
  operationGas: bigint;
  rewardContext: RewardContext;
}

/** Aggregate profit of claiming every prover-tipped message across a fed range of checkpoints, in
 *  the price oracle's common quote currency. */
export interface ProverProfitEstimate {
  // Net profit: total reward value − total gas cost value.
  profit: bigint;
  // Prover tips + subsidy across all claims, valued in the common quote currency.
  rewardValue: bigint;
  // Cost of the prover-claim gas, valued in the common quote currency.
  gasCostValue: bigint;
  // Total prover-claim gas units across all portals.
  gas: bigint;
  // Number of claimable and profitable messages found.
  claimCount: number;
}
