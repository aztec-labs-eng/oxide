import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';

import { ProverClaim, RewardContext } from '@oxide/l1-contracts/pool.js';

import { Hex } from 'viem';

import { ObservedTx, PortalContext, TxRef } from '../types.js';

export { ObservedTx, PortalContext, TxRef } from '../types.js';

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
  // There may be more than one withdrawal for a portal in a transaction.
  // This is the index of the withdrawal in the array of qualifying withdrawals.
  withdrawalIndex: number;
  // If there are multiple messages with the same content in the tx, this should be set to the index of the message in
  // the tx's l2ToL1Msgs array.
  messageIndexInTx?: number;
}

/** Discovery adaptor: all the prover-claim policy (early submit) needs. */
export interface ProverClaimDiscoveryPortalAdaptor {
  /** Discover the prover-claimable messages in `tx`, for pricing and grouping (pre- or post-proof). */
  buildProverClaims(tx: ObservedTx, portal: PortalContext): ProverClaimResult[] | Promise<ProverClaimResult[]>;
}

/** Extends discovery with claim assembly. Required by the reward collector to submit claims. */
export interface ProverClaimPortalAdaptor extends ProverClaimDiscoveryPortalAdaptor {
  /** Assemble the data to be sent to the portal contract's `consumeProverClaimContext` for the withdrawal at
   * `withdrawalIndex` in the tx. */
  buildProverClaimData(
    tx: TxRef,
    withdrawalIndex: number,
    proofLength: bigint,
    portal: PortalContext,
  ): Promise<ProverClaim>;
}

export interface ProverPortalGasModel {
  // Gas cost of Portal.releaseFunds(...) call per batch.
  releaseFundsGas: bigint;
  // Gas cost of SubsidyManager.proverSubsidy(...) call per claim.
  subsidyGas: bigint;
  // Gas cost of SubsidyManager.releaseFunds(...) call per batch.
  subsideReleaseFundsGas: bigint;
}

export interface ClaimPolicy {
  // Minimum reward for a claim, denominated in the portal token. Default to config.CLAIM_POLICY__MIN_PROVER_REWARD.
  minProverReward: bigint;
  // Minimum profit of a single claim, in the oracle's common quote currency. A claim below this is excluded.
  // Default to config.CLAIM_POLICY__MIN_CLAIM_PROFIT.
  minClaimProfit: bigint;
  // Minimum per-claim profit margin in basis points, measured against reward value.
  // Default to config.CLAIM_POLICY__MIN_CLAIM_PROFIT_MARGIN_BPS.
  minClaimProfitMarginBps: bigint;
  // Minimum batch profit in the oracle's common quote currency. Default to config.CLAIM_POLICY__MIN_BATCH_PROFIT.
  minBatchProfit: bigint;
  // Minimum batch profit margin in basis points, measured against reward value. Default to config.CLAIM_POLICY__MIN_BATCH_PROFIT_MARGIN_BPS.
  minBatchProfitMarginBps: bigint;
}

export interface ProverPortalConfig {
  context: PortalContext;
  adaptor: ProverClaimDiscoveryPortalAdaptor;
  gasModel: ProverPortalGasModel;
  policy?: Partial<ClaimPolicy>;
}

/** Portal config for the claim collector: its adaptor can also assemble claims for submission. */
export interface ProverClaimPortalConfig extends ProverPortalConfig {
  adaptor: ProverClaimPortalAdaptor;
}

/** A discovered prover-claimable message: enough to price it (`rewardContext`, `operationGas`) and,
 *  via `txRef` + `withdrawalIndex`, to later assemble the submittable claim through the adaptor. */
export interface DiscoveredClaim {
  portalId: string;
  checkpointNumber: CheckpointNumber;
  operationGas: bigint;
  rewardContext: RewardContext;
  txRef: TxRef;
  withdrawalIndex: number;
  leafId: bigint;
}
