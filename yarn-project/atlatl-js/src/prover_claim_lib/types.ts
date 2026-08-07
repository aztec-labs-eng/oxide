import { CheckpointNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';

import { ProverClaim, RewardContext } from '@oxide/l1-contracts/pool.js';

import { Hex } from 'viem';

import { SubsidyModel } from '../subsidy_model.js';
import { ObservedTx, PortalContext, TxRef } from '../types.js';

export type { SubsidyModel } from '../subsidy_model.js';
export type { ObservedTx, PortalContext, TxRef } from '../types.js';

export interface ProverClaimResult {
  content: Fr;
  operationSelector: Hex;
  proverTip: bigint;
  policyData: Hex;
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

/** Outcome of assembling a single claim.
 *  - `success`: submit it.
 *  - `error`: **permanent** — exclude from the batch and advance past it (e.g. the burn is cut off by a freeze,
 *    or its withdrawal signature is bogus and no TEE will ever sign the finalization).
 *  - `retry`: **transient** — a deterministic re-attempt with the same inputs might succeed (e.g. an RPC hiccup,
 *    a temporarily unreachable enclave). Exclude from this batch AND keep the range retryable so the collector
 *    doesn't silently advance its cursor past a still-claimable tip. */
export type BuildProverClaimResult =
  | { status: 'success'; proverClaim: ProverClaim }
  | { status: 'error'; reason: string }
  | { status: 'retry'; reason: string };

/** Extends discovery with claim assembly. Required by the reward collector to submit claims. */
export interface ProverClaimPortalAdaptor extends ProverClaimDiscoveryPortalAdaptor {
  /** Assemble the data to be sent to the portal contract's `consumeProverClaimContext` for the withdrawal at
   * `withdrawalIndex` in the tx. */
  buildProverClaimData(
    tx: TxRef,
    withdrawalIndex: number,
    proofLength: bigint,
    portal: PortalContext,
  ): Promise<BuildProverClaimResult>;
}

export interface ClaimPolicy {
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
  // Maximum number of claims a batch may contain. The batch is filled to this cap (and to the tx gas cap) then
  // trimmed for profitability. Omit for no item cap — only the tx gas cap and profitability bound the batch.
  maxItemsPerBatch?: number;
}

export interface ProverPortalConfig {
  context: PortalContext;
  adaptor: ProverClaimDiscoveryPortalAdaptor;
  subsidyModel: SubsidyModel;
  policy?: Partial<ClaimPolicy>;
}

/** Portal config for the claim collector: its adaptor can also assemble claims for submission. */
export interface ProverClaimPortalConfig extends ProverPortalConfig {
  adaptor: ProverClaimPortalAdaptor;
}

export interface DiscoveredClaim {
  portalId: string;
  checkpointNumber: CheckpointNumber;
  rewardContext: RewardContext;
  txRef: TxRef;
  withdrawalIndex: number;
  leafId: bigint;
}
