import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { Buffer32 } from '@aztec/foundation/buffer';
import type { EthAddress } from '@aztec/foundation/eth-address';

import type { Hex } from 'viem';

/** Lifecycle states for non-deposit jobs discovered from public logs. */
export const JOB_STATUSES = ['queued', 'deferred', 'submitted', 'confirmed', 'skipped', 'failed'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export type WithdrawalJobStatus = JobStatus;

/** Distinguishes job tables that share transaction-attempt tracking. */
export const JOB_KINDS = ['deposit', 'withdrawal'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** Last observed reason a SIPA sweep stayed pending after a retry check. */
export const PENDING_SIPA_SWEEP_REASONS = ['unprofitable', 'insolvent_subsidy', 'gas_too_high'] as const;
export type PendingSIPASweepReason = (typeof PENDING_SIPA_SWEEP_REASONS)[number];

/** Debug-only sources that can make a SIPA/token target worth rechecking. */
export const SIPA_SWEEP_TRIGGER_SOURCES = ['balance', 'transfer'] as const;
export type SIPASweepTriggerSource = (typeof SIPA_SWEEP_TRIGGER_SOURCES)[number];

/** Lifecycle states for L1 transaction attempts made for relayer work. */
export const TX_ATTEMPT_STATUSES = ['pending', 'confirmed', 'replaced', 'reverted', 'dropped'] as const;
export type TxAttemptStatus = (typeof TX_ATTEMPT_STATUSES)[number];

/** Stable `LogCursor.source` keys for each watched log stream. */
export const LogCursorSources = {
  sipaBroadcaster: 'sipaBroadcaster',
  l1TransferDiscovery: 'l1TransferDiscovery',
  withdrawalDiscovery: 'withdrawalDiscovery',
} as const;
export type LogCursorSource = (typeof LogCursorSources)[keyof typeof LogCursorSources];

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
 *
 * `logOffset` is set only for tag-paginated L2 streams: the count of the tag's logs at or below `blockNumber`, which is
 * the proven tip for those streams. The archiver returns a tag's logs oldest-first with no block-range filter, so the
 * offset lets the next poll resume at `floor(logOffset / pageSize)` instead of re-paging the whole tag history. It
 * advances only with `blockNumber`, so a proven prefix that can never reorg is the only thing it counts.
 */
export interface BaseLogCursor {
  source: LogCursorSource;
  networkName: string;
  blockNumber: bigint;
  logOffset?: bigint;
  updatedAt?: Date;
  lastPolledAt?: Date;
}

export interface L1LogCursor extends BaseLogCursor {
  address: EthAddress;
}

export interface L2LogCursor extends BaseLogCursor {
  address: AztecAddress;
}

export type LogCursor = L1LogCursor | L2LogCursor;

/**
 * SIPA discovered from the SIPA broadcast log.
 *
 * This is deposit metadata, not a work item. Balances, rewards, gas estimates, and profitability are loaded from chain
 * each time the relayer evaluates a sweep.
 */
export interface KnownSIPA {
  registry: EthAddress;
  sipaBroadcaster: AztecAddress;
  l2LogId: string;
  resolver?: EthAddress;
  /** Stealth recipient commitment (bytes32), not an address. */
  recipientHash: Buffer32;
  recoveryAddress: EthAddress;
  rollupVersion: bigint;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
  depositAddress: EthAddress;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * One pending sweep target. The operational work item is keyed by `(depositAddress, token)` because a SIPA sweep drains
 * the whole token balance, regardless of which transfer or balance check made the target visible.
 *
 * The row holds no balance/reward/profitability data; those values are loaded from chain each time the relayer evaluates
 * the sweep.
 */
export interface PendingSIPASweep {
  depositAddress: EthAddress;
  /** Token observed at the SIPA and passed to `sweep(token, relayer)`. */
  token: EthAddress;
  lastCheckedAt?: Date;
  nextCheckAt?: Date;
  lastReason?: PendingSIPASweepReason;
  createdAt?: Date;
  updatedAt?: Date;
}

/** A sweep resolves a `(depositAddress, token)` pair, not an individual transfer. */
export interface PendingSIPASweepTarget {
  depositAddress: EthAddress;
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
  depositAddress: EthAddress;
  token: EthAddress;
  chainId: bigint;
  block?: bigint;
  txHash?: Hex;
  logIndex?: number;
  balance?: bigint;
  observedAt?: Date;
}

/** Persistent withdrawal work item. Big integer fields are stored as decimal strings by adapters. */
export interface WithdrawalJob {
  id: string;
  withdrawalTxHash: string;
  withdrawalIndex: number;
  portal: string;
  pool: string;
  recipient: string;
  amount: bigint;
  processorTip: bigint;
  proverTip: bigint;
  epochNumber: bigint;
  checkpointNumber: bigint;
  messageLeafIndex: bigint;
  operationSelector: 'withdraw' | 'refundWithdrawal';
  processData: string;
  expectedReward: bigint;
  status: WithdrawalJobStatus;
  createdAt?: Date;
  updatedAt?: Date;
  leasedBy?: string;
  leaseExpiresAt?: Date;
}

/** One submitted L1 transaction for a work item. Multiple attempts can exist for replacement/retry flows. */
export interface TxAttempt {
  jobKind: JobKind;
  jobId: string;
  txHash: Hex;
  nonce: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  submittedAt: Date;
  status: TxAttemptStatus;
  updatedAt?: Date;
}

/** Env-registry Oxide deployment coordinates persisted with relayer state. */
export interface RelayerDeployment {
  chainId: bigint;
  portal: string;
  l2Token: string;
  rollupVersion: bigint;
  registry?: string;
  sipaBroadcaster?: string;
}

/** Minimal state-store contract shared by SQLite now and DynamoDB-style adapters later. */
export interface StateStore {
  close(): Promise<void>;
  upsertL1Cursor(cursor: L1LogCursor): Promise<void>;
  getL1Cursor(key: Pick<L1LogCursor, 'source' | 'networkName' | 'address'>): Promise<L1LogCursor | undefined>;
  upsertL2Cursor(cursor: L2LogCursor): Promise<void>;
  getL2Cursor(key: Pick<L2LogCursor, 'source' | 'networkName' | 'address'>): Promise<L2LogCursor | undefined>;
  upsertKnownSIPA(sipa: KnownSIPA): Promise<void>;
  getKnownSIPA(depositAddress: EthAddress): Promise<KnownSIPA | undefined>;
  listKnownSIPAs(): Promise<KnownSIPA[]>;
  upsertPendingSIPASweep(sweep: PendingSIPASweep, opts?: UpsertPendingSIPASweepOptions): Promise<void>;
  getPendingSIPASweep(target: PendingSIPASweepTarget): Promise<PendingSIPASweep | undefined>;
  listPendingSIPASweeps(filter?: PendingSIPASweepFilter): Promise<PendingSIPASweep[]>;
  updatePendingSIPASweepRetry(target: PendingSIPASweepTarget, retry: PendingSIPASweepRetry): Promise<boolean>;
  deletePendingSIPASweepsForTarget(target: PendingSIPASweepTarget): Promise<boolean>;
  recordSIPASweepTrigger(trigger: SIPASweepTrigger): Promise<void>;
  listSIPASweepTriggers(target?: PendingSIPASweepTarget): Promise<SIPASweepTrigger[]>;
  upsertWithdrawalJob(job: WithdrawalJob): Promise<void>;
  getWithdrawalJob(id: string): Promise<WithdrawalJob | undefined>;
  claimNextWithdrawalJob(workerId: string, leaseTtlMs: number, now?: Date): Promise<WithdrawalJob | undefined>;
  releaseWithdrawalJob(id: string, workerId: string): Promise<boolean>;
  updateWithdrawalJobStatus(id: string, status: WithdrawalJobStatus): Promise<boolean>;
  upsertTxAttempt(attempt: TxAttempt): Promise<void>;
  listTxAttempts(key: Pick<TxAttempt, 'jobKind' | 'jobId'>): Promise<TxAttempt[]>;
}
