import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Buffer32 } from '@aztec/foundation/buffer';
import type { EthAddress } from '@aztec/foundation/eth-address';

import type { PortalContext } from '@oxide/atlatl-oxide/types.js';
import type { WithdrawalJobStore } from '@oxide/atlatl-oxide/withdrawal_store.js';
import type { L1OperationCondition, L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';

import type { Hex } from 'viem';

/** Last observed reason a SIPA sweep stayed pending after a retry check. */
export const PENDING_SIPA_SWEEP_REASONS = ['unprofitable', 'screening_error'] as const;
export type PendingSIPASweepReason = (typeof PENDING_SIPA_SWEEP_REASONS)[number];

/** Debug-only sources that can make a SIPA/token target worth rechecking. */
export const SIPA_SWEEP_TRIGGER_SOURCES = ['balance', 'transfer'] as const;
export type SIPASweepTriggerSource = (typeof SIPA_SWEEP_TRIGGER_SOURCES)[number];

/** Stable `LogCursor.source` keys for each watched log stream. */
export const LogCursorSources = {
  sipaBroadcaster: 'sipaBroadcaster',
  l1TransferDiscovery: 'l1TransferDiscovery',
  l1OperationBroadcaster: 'l1OperationBroadcaster',
  l1OperationTransferDiscovery: 'l1OperationTransferDiscovery',
} as const;
export type LogCursorSource = (typeof LogCursorSources)[keyof typeof LogCursorSources];

/** Last observed reason an L1 operation stayed pending after a retry check. */
export const PENDING_L1_OPERATION_REASONS = ['unprofitable', 'simulation_reverted', 'screening_error'] as const;
export type PendingL1OperationReason = (typeof PENDING_L1_OPERATION_REASONS)[number];

/**
 * `waiting` costs nothing but a row: the operation's condition has not fired, so the submitter never sees it and
 * never simulates it. The syncer owns the move to `pending`.
 *
 * Terminal statuses (`executed`, `dropped`, `blocked`) stay in the table so a re-scan of the L2 broadcast log cannot
 * resurrect an operation that was already executed, given up on, or refused by the sanctions screen.
 */
export const L1_OPERATION_STATUSES = ['waiting', 'pending', 'executed', 'dropped', 'blocked'] as const;
export type L1OperationStatus = (typeof L1_OPERATION_STATUSES)[number];

/** Why a waiting Balance operation was woken; debug metadata, like {@link SIPASweepTrigger}. */
export const L1_OPERATION_BALANCE_TRIGGER_SOURCES = ['balance', 'transfer'] as const;
export type L1OperationBalanceTriggerSource = (typeof L1_OPERATION_BALANCE_TRIGGER_SOURCES)[number];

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
  resweepable: boolean;
  retiredAt?: Date;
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
  /** Hash of the L2 block the broadcast tx was last seen in; re-read when the proven tip passes the block. */
  l2BlockHash?: string;
  target: EthAddress;
  payoutToken: EthAddress;
  calldata: Buffer;
  /** The broadcaster-chosen condition that must fire before the operation leaves `waiting`. */
  condition: L1OperationCondition;
  status: L1OperationStatus;
  /** Consecutive failed executor simulations; the submitter drops the operation past its retry budget. */
  attempts: number;
  lastCheckedAt?: Date;
  nextCheckAt?: Date;
  /** When a waiting Balance operation's `balanceOf` was last read; drives the periodic revalidation. */
  lastBalanceCheckAt?: Date;
  lastReason?: PendingL1OperationReason;
  createdAt?: Date;
  updatedAt?: Date;
}

/** Debug metadata for why a waiting Balance operation was woken. Reorg handling reads `block`. */
export interface L1OperationBalanceTrigger {
  triggerId: string;
  operationId: Hex;
  source: L1OperationBalanceTriggerSource;
  block?: bigint;
  txHash?: Hex;
  logIndex?: number;
  balance?: bigint;
  observedAt?: Date;
}

/** One waiting Balance operation and the `(token, account)` pair its condition names. */
export interface WaitingBalanceOperation {
  operationId: Hex;
  token: EthAddress;
  account: EthAddress;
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
  /** SIPAs the relayer still acts on; retired and blocked ones are excluded. */
  countKnownSIPAs(): Promise<number>;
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
  /** The L2 block the operations of this broadcast tx are recorded at, or undefined if the tx is unknown. */
  l2BlockForL2Tx(sipaBroadcaster: AztecAddress, l2TxHash: string): Promise<bigint | undefined>;
  /** Re-anchors every operation of a broadcast tx that was pruned and re-included in a different block. */
  setL1OperationL2Block(sipaBroadcaster: AztecAddress, l2TxHash: string, block: bigint, hash?: string): Promise<void>;
  /** Only `pending` rows; a `waiting` operation is never handed to the submitter. */
  listPendingL1Operations(filter?: PendingL1OperationFilter): Promise<PendingL1Operation[]>;
  /** Waiting operations of one condition kind, oldest first. */
  listWaitingL1Operations(kind: L1OperationConditionKind, limit?: number): Promise<PendingL1Operation[]>;
  /** Waiting Balance operations whose condition names `token` and one of `accounts`; one indexed lookup. */
  findWaitingBalanceOperations(token: EthAddress, accounts: EthAddress[]): Promise<WaitingBalanceOperation[]>;
  /** Waiting Balance operations never balance-checked or checked before `before`, oldest first. */
  listBalanceOperationsDueForCheck(before: Date, limit: number): Promise<WaitingBalanceOperation[]>;
  markL1OperationBalanceChecked(operationId: Hex, at?: Date): Promise<void>;
  /** `waiting` → `pending`, due immediately. False when the operation is no longer waiting. */
  wakeL1Operation(operationId: Hex): Promise<boolean>;
  /** Back to `waiting` with a fresh retry budget; for an operation woken by a trigger a reorg took away. */
  returnL1OperationToWaiting(operationId: Hex): Promise<boolean>;
  recordL1OperationBalanceTrigger(trigger: L1OperationBalanceTrigger): Promise<void>;
  listL1OperationBalanceTriggers(operationId?: Hex): Promise<L1OperationBalanceTrigger[]>;
  /** Drops triggers from reorged-out blocks and returns the operations that were woken by them. */
  deleteL1OperationBalanceTriggersFromBlock(block: bigint): Promise<Hex[]>;
  updatePendingL1OperationRetry(operationId: Hex, retry: PendingL1OperationRetry): Promise<boolean>;
  setL1OperationStatus(operationId: Hex, status: L1OperationStatus): Promise<boolean>;
  // Write-through withdrawal job store for the withdrawal processor, keyed to the given portal contexts.
  createWithdrawalJobStore(portals: PortalContext[]): Promise<WithdrawalJobStore>;
}
