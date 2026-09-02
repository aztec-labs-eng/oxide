import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Buffer32 } from '@aztec/foundation/buffer';
import type { EthAddress } from '@aztec/foundation/eth-address';

import type { PortalContext } from '@oxide/atlatl-oxide/types.js';
import type { WithdrawalJobStore } from '@oxide/atlatl-oxide/withdrawal_store.js';

import type { Hex } from 'viem';

/** Last observed reason a SIPA sweep stayed pending after a retry check. */
export const PENDING_SIPA_SWEEP_REASONS = ['unprofitable', 'screening_error'] as const;
export type PendingSIPASweepReason = (typeof PENDING_SIPA_SWEEP_REASONS)[number];

/** A permanent failure for the current SIPA payload. A newer broadcast with changed proofs clears this state. */
export const TERMINAL_SIPA_REASONS = ['domain_auth_expired', 'terms_expired'] as const;
export type TerminalSIPAReason = (typeof TERMINAL_SIPA_REASONS)[number];

/** Debug-only sources that can make a SIPA/token target worth rechecking. */
export const SIPA_SWEEP_TRIGGER_SOURCES = ['balance', 'transfer'] as const;
export type SIPASweepTriggerSource = (typeof SIPA_SWEEP_TRIGGER_SOURCES)[number];

/** Stable `LogCursor.source` keys for each watched log stream. */
export const LogCursorSources = {
  sipaBroadcaster: 'sipaBroadcaster',
  l1TransferDiscovery: 'l1TransferDiscovery',
  l1OperationBroadcaster: 'l1OperationBroadcaster',
} as const;
export type LogCursorSource = (typeof LogCursorSources)[keyof typeof LogCursorSources];

/** Last observed reason an L1 operation stayed pending after a retry check. */
export const PENDING_L1_OPERATION_REASONS = ['unprofitable', 'simulation_reverted'] as const;
export type PendingL1OperationReason = (typeof PENDING_L1_OPERATION_REASONS)[number];

/**
 * Terminal statuses stay in the table so a re-scan of the L2 broadcast log cannot resurrect an operation that was
 * already executed or given up on.
 */
export const L1_OPERATION_STATUSES = ['pending', 'executed', 'dropped'] as const;
export type L1OperationStatus = (typeof L1_OPERATION_STATUSES)[number];

/**
 * Per-stream log cursor. The `(source, networkName, address)` tuple is the stable key.
 *
 * The cursor records the last fully-processed block for a stream; intra-block precision is unnecessary because
 * discovered work is upserted idempotently, so re-scanning a block on restart only re-applies work that already exists.
 * `address` is domain-typed: an `EthAddress` for L1 streams, an `AztecAddress` for L2 streams.
 *
 * Two timestamps with distinct meanings:
 * - `updatedAt`: when the stored block last advanced. Basis for staleness, not liveness.
 * - `lastPolledAt`: when the stream was last polled, even if the head did not move. The watcher heartbeat; a quiet
 *   chain keeps bumping it while a dead watcher does not, which is what separates "idle" from "stuck".
 */
export interface BaseLogCursor {
  source: LogCursorSource;
  networkName: string;
  blockNumber: bigint;
  updatedAt?: Date;
  lastPolledAt?: Date;
}

export interface L1LogCursor extends BaseLogCursor {
  address: EthAddress;
  blockHash?: Hex;
}

export interface L2LogCursor extends BaseLogCursor {
  address: AztecAddress;
}

export type LogCursor = L1LogCursor | L2LogCursor;

/**
 * SIPA discovered from a SIPA broadcast. Intent-agnostic: the relayer never decodes the intent, it just carries the
 * opaque `(intentData, proofs)` payload from the broadcast to the sweep.
 *
 * This is discovery metadata, not a work item. Balances, rewards, gas estimates, and profitability are loaded from
 * chain each time the relayer evaluates a sweep.
 */
export interface KnownSIPA {
  registry: EthAddress;
  sipaBroadcaster: AztecAddress;
  l2LogId: string;
  resolver?: EthAddress;
  /** The intent implementation the clone proxies (deposit, registration, ...); the intent type, from the broadcast. */
  implementation: EthAddress;
  /** keccak256(intentData); the single word the SIPA address commits to. */
  intentHash: Buffer32;
  /** The opaque abi-encoded `(intentData, proofs)` the sweep reveals, recovered from the broadcast's public call args. */
  intentPayload: Buffer;
  recoveryAddress: EthAddress;
  rollupVersion: bigint;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
  resweepable: boolean;
  retiredAt?: Date;
  /** A terminal failure for this payload. A newer broadcast clears this state. */
  terminalReason?: TerminalSIPAReason;
  terminalAt?: Date;
  sipa: EthAddress;
  /**
   * L1 block observed when this SIPA was first discovered. It is the fixed start, less the configured lookback, of
   * the range the funder screen reads. A later observation never supplies it: a late anchor reads a range that can
   * miss the funding.
   */
  discoveryL1Block?: bigint;
  /**
   * Highest L1 block whose transfers into this SIPA the funder screen has read, held back below the tip so a reorg
   * cannot strand a transfer above it. It is a scan cursor and nothing more: whether a funder is listed is decided
   * from the sanctions list on each screen, never from this mark.
   */
  screenedThroughL1Block?: bigint;
  createdAt?: Date;
  updatedAt?: Date;
  lastBalanceCheckedAt?: Date;
}

/**
 * One pending sweep target. The operational work item is keyed by `(sipa, token)` because a SIPA sweep drains
 * the whole token balance, regardless of which transfer or balance check made the target visible.
 *
 * The row holds no balance/reward/profitability data; those values are loaded from chain each time the relayer evaluates
 * the sweep.
 */
export interface PendingSIPASweep {
  sipa: EthAddress;
  /** Token observed at the SIPA and passed to `sweep(token, relayer)`. */
  token: EthAddress;
  lastCheckedAt?: Date;
  nextCheckAt?: Date;
  lastReason?: PendingSIPASweepReason;
  createdAt?: Date;
  updatedAt?: Date;
}

/** A sweep resolves a `(sipa, token)` pair, not an individual transfer. */
export interface PendingSIPASweepTarget {
  sipa: EthAddress;
  token: EthAddress;
}

export interface UpsertPendingSIPASweepOptions {
  /**
   * Clear retry backoff when the target is already pending. Used for fresh transfer logs that should wake an
   * unprofitable/deferred target immediately.
   */
  wake?: boolean;
}

export interface PendingSIPASweepRetry {
  lastCheckedAt?: Date;
  nextCheckAt?: Date;
  lastReason?: PendingSIPASweepReason;
}

export interface PendingSIPASweepFilter {
  dueAt?: Date;
  limit?: number;
}

/**
 * Debug metadata for why a SIPA/token target was considered. Trigger records are not operational work items and do not
 * affect sweep eligibility.
 */
export interface SIPASweepTrigger {
  triggerId: string;
  source: SIPASweepTriggerSource;
  sipa: EthAddress;
  token: EthAddress;
  chainId: bigint;
  block?: bigint;
  txHash?: Hex;
  logIndex?: number;
  balance?: bigint;
  observedAt?: Date;
}

/**
 * An L1 operation recovered from a broadcast tx's public call arguments. Keyed by the content hash of
 * `(target, payoutToken, calldata)` so rebroadcasts collapse into one work item.
 */
export interface PendingL1Operation {
  operationId: Hex;
  sipaBroadcaster: AztecAddress;
  l2TxHash: string;
  l2BlockNumber: bigint;
  target: EthAddress;
  payoutToken: EthAddress;
  calldata: Buffer;
  status: L1OperationStatus;
  /** Consecutive failed executor simulations; the submitter drops the operation past its retry budget. */
  attempts: number;
  lastCheckedAt?: Date;
  nextCheckAt?: Date;
  lastReason?: PendingL1OperationReason;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface PendingL1OperationRetry {
  lastCheckedAt?: Date;
  nextCheckAt?: Date;
  lastReason?: PendingL1OperationReason;
  incrementAttempts?: boolean;
}

export interface PendingL1OperationFilter {
  dueAt?: Date;
  limit?: number;
}

/** Deployment-env manifest Oxide deployment coordinates persisted with relayer state. */
export interface RelayerDeployment {
  chainId: bigint;
  portal: string;
  l2Token: string;
  rollupVersion: bigint;
  registry?: string;
  sipaBroadcaster?: string;
}

/**
 * Relayer operational state.
 */
export interface StateStore {
  upsertL1Cursor(cursor: L1LogCursor): Promise<void>;
  getL1Cursor(key: Pick<L1LogCursor, 'source' | 'networkName' | 'address'>): Promise<L1LogCursor | undefined>;
  upsertL2Cursor(cursor: L2LogCursor): Promise<void>;
  getL2Cursor(key: Pick<L2LogCursor, 'source' | 'networkName' | 'address'>): Promise<L2LogCursor | undefined>;
  upsertKnownSIPA(sipa: KnownSIPA): Promise<void>;
  getKnownSIPA(sipa: EthAddress): Promise<KnownSIPA | undefined>;
  listKnownSIPAs(): Promise<KnownSIPA[]>;
  /** Filters `recipients` down to known SIPAs that are neither blocked nor retired. */
  findKnownUnblockedSIPAs(recipients: EthAddress[]): Promise<EthAddress[]>;
  listSIPAsDueForBalanceCheck(before: Date, limit: number): Promise<EthAddress[]>;
  markSIPABalanceChecked(sipa: EthAddress, at?: Date): Promise<void>;
  /** Records how far the funder screen has read this SIPA's transfers. Never moves backwards. */
  markSIPAScreenedThrough(sipa: EthAddress, block: bigint): Promise<void>;
  /** Adds funders of a SIPA to the set the screen re-checks against the sanctions list. Repeats are ignored. */
  recordSIPAFunders(sipa: EthAddress, funders: EthAddress[]): Promise<void>;
  /** Every address known to have funded a SIPA. */
  listSIPAFunders(sipa: EthAddress): Promise<EthAddress[]>;
  retireKnownSIPA(sipa: EthAddress): Promise<boolean>;
  /** Stops all sweep retries for the current payload without retiring the SIPA. */
  markKnownSIPATerminal(sipa: EthAddress, reason: TerminalSIPAReason): Promise<boolean>;
  upsertPendingSIPASweep(sweep: PendingSIPASweep, opts?: UpsertPendingSIPASweepOptions): Promise<void>;
  getPendingSIPASweep(target: PendingSIPASweepTarget): Promise<PendingSIPASweep | undefined>;
  listPendingSIPASweeps(filter?: PendingSIPASweepFilter): Promise<PendingSIPASweep[]>;
  updatePendingSIPASweepRetry(target: PendingSIPASweepTarget, retry: PendingSIPASweepRetry): Promise<boolean>;
  deletePendingSIPASweepsForTarget(target: PendingSIPASweepTarget): Promise<boolean>;
  blockSIPA(sipa: EthAddress, reason?: string): Promise<void>;
  listBlockedSIPAs(): Promise<EthAddress[]>;
  recordSIPASweepTrigger(trigger: SIPASweepTrigger): Promise<void>;
  listSIPASweepTriggers(target?: PendingSIPASweepTarget): Promise<SIPASweepTrigger[]>;
  deleteSIPASweepTriggersFromBlock(block: bigint): Promise<number>;
  /** Insert-if-absent: terminal rows are never resurrected by a re-scan. */
  upsertPendingL1Operation(operation: PendingL1Operation): Promise<void>;
  getPendingL1Operation(operationId: Hex): Promise<PendingL1Operation | undefined>;
  hasL1OperationsForL2Tx(sipaBroadcaster: AztecAddress, l2TxHash: string): Promise<boolean>;
  listPendingL1Operations(filter?: PendingL1OperationFilter): Promise<PendingL1Operation[]>;
  updatePendingL1OperationRetry(operationId: Hex, retry: PendingL1OperationRetry): Promise<boolean>;
  setL1OperationStatus(operationId: Hex, status: L1OperationStatus): Promise<boolean>;
  // Write-through withdrawal job store for the withdrawal processor, keyed to the given portal contexts.
  createWithdrawalJobStore(portals: PortalContext[]): Promise<WithdrawalJobStore>;
}
