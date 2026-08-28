import { CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';

import { ProverClaim } from '@oxide/l1-contracts/oxide_portal.js';

import { ObservedTx, PortalContext, TxRef } from '../types.js';

export type { ObservedTx, PortalContext, TxRef } from '../types.js';

export interface ProverClaimResult {
  content: Fr;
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

/** Assembled claim ready to submit, or an error the collector must exclude from the batch (e.g. the burn is
 *  cut off by a freeze). */
export type BuildProverClaimResult =
  | { status: 'success'; proverClaim: ProverClaim }
  | { status: 'error'; reason: string };

/** Extends discovery with claim assembly. Required by the reward collector to submit claims. */
export interface ProverClaimPortalAdaptor extends ProverClaimDiscoveryPortalAdaptor {
  /** Assemble the data for the Portal `claimProverTips` call for the withdrawal at
   * `withdrawalIndex` in the tx. */
  buildProverClaimData(
    tx: TxRef,
    withdrawalIndex: number,
    proofLength: bigint,
    portal: PortalContext,
  ): Promise<BuildProverClaimResult>;
}

export interface ProverPortalConfig {
  context: PortalContext;
  adaptor: ProverClaimDiscoveryPortalAdaptor;
}

/** Portal config for the claim collector. Its adaptor can assemble claims for submission. */
export interface ProverClaimPortalConfig extends ProverPortalConfig {
  adaptor: ProverClaimPortalAdaptor;
  quoteProverSubsidy: (claimCount: bigint) => Promise<bigint>;
}

export interface DiscoveredClaim {
  portalId: string;
  checkpointNumber: CheckpointNumber;
  epochNumber: EpochNumber;
  proverTip: bigint;
  txRef: TxRef;
  withdrawalIndex: number;
  leafId: bigint;
}
