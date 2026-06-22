import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { EthAddress } from '@aztec/foundation/eth-address';

/** Lifecycle states for non-deposit jobs discovered from public logs. */
export const JOB_STATUSES = ['queued', 'deferred', 'submitted', 'confirmed', 'skipped', 'failed'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export type WithdrawalJobStatus = JobStatus;

/** Distinguishes job tables that share transaction-attempt tracking. */
export const JOB_KINDS = ['deposit', 'withdrawal'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** Last observed reason a SIPA sweep stayed pending after a retry check. */
export const PENDING_SIPA_SWEEP_REASONS = ['unprofitable', 'insolvent_subsidy', 'gas_too_high'] as const;
export type PendingSipaSweepReason = (typeof PENDING_SIPA_SWEEP_REASONS)[number];

/** Lifecycle states for L1 transaction attempts made for relayer work. */
export const TX_ATTEMPT_STATUSES = ['pending', 'confirmed', 'replaced', 'reverted', 'dropped'] as const;
export type TxAttemptStatus = (typeof TX_ATTEMPT_STATUSES)[number];

/** Stable `LogCursor.source` keys for each watched log stream. */
export const LOG_CURSOR_SOURCES = [
  'l1',
  'l2',
  'l2Publisher',
  'l1Registry',
  'l1TransferDiscovery',
  'l1TransferRelayResolved',
  'withdrawals',
] as const;
export type LogCursorSource = (typeof LOG_CURSOR_SOURCES)[number];

/** Named cursor sources used by deposit watchers. */
export const LogCursorSources = {
  l2Publisher: 'l2Publisher',
  l1Registry: 'l1Registry',
  l1TransferDiscovery: 'l1TransferDiscovery',
} as const satisfies Record<string, LogCursorSource>;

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
}

export interface L2LogCursor extends BaseLogCursor {
  address: AztecAddress;
}

export type LogCursor = L1LogCursor | L2LogCursor;

/**
 * SIPA discovered from the L2 Publisher resolution log.
 *
 * This is deposit metadata, not a work item. Balances, rewards, gas estimates, and profitability are loaded from chain
 * each time the relayer evaluates a sweep.
 *
 * Keyed by `depositAddress` alone: the store assumes a single L1 chain. A multi-chain relayer would need a chain
 * dimension here (and on `PendingSipaSweep`), matching how `LogCursor` keys by `networkName`.
 */
export interface KnownSipa {
  registry: string;
  l2Publisher: string;
  l2LogId: string;
  resolver?: string;
  recipientHash: string;
  recoveryAddress: string;
  rollupVersion: bigint;
  depositPool: string;
  depositFeeStore: string;
  depositAddress: string;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * One ERC20 Transfer observed landing on a known SIPA. Each transfer is its own row, keyed by the transfer's on-chain
 * coordinates, so a new transfer to the same SIPA is simply a new row rather than a mutation of an existing one.
 *
 * The row holds no balance/reward/profitability data. A sweep drains the SIPA's whole token balance, so all rows for a
 * given `(depositAddress, token)` resolve together: once one sweep confirms (or the balance is already zero) every row
 * for that pair is deleted.
 */
export interface PendingSipaSweep {
  /** Transfer identity, typically `chainId:txHash:logIndex`. */
  id: string;
  depositAddress: string;
  /** Token moved by the Transfer event and passed to `sweep(token, relayer)`. */
  token: string;
  block: bigint;
  txHash: string;
  logIndex: number;
  lastCheckedAt?: Date;
  nextCheckAt?: Date;
  lastReason?: PendingSipaSweepReason;
  createdAt?: Date;
  updatedAt?: Date;
}

/** A sweep resolves a `(depositAddress, token)` pair, not an individual transfer. */
export interface PendingSipaSweepTarget {
  depositAddress: string;
  token: string;
}

export interface PendingSipaSweepRetry {
  lastCheckedAt?: Date;
  nextCheckAt?: Date;
  lastReason?: PendingSipaSweepReason;
}

export interface PendingSipaSweepFilter {
  dueAt?: Date;
  limit?: number;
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
  txHash: string;
  nonce: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  submittedAt: Date;
  status: TxAttemptStatus;
  updatedAt?: Date;
}

/** Minimal state-store contract shared by SQLite now and DynamoDB-style adapters later. */
export interface StateStore {
  close(): Promise<void>;
  upsertL1Cursor(cursor: L1LogCursor): Promise<void>;
  getL1Cursor(key: Pick<L1LogCursor, 'source' | 'networkName' | 'address'>): Promise<L1LogCursor | undefined>;
  upsertL2Cursor(cursor: L2LogCursor): Promise<void>;
  getL2Cursor(key: Pick<L2LogCursor, 'source' | 'networkName' | 'address'>): Promise<L2LogCursor | undefined>;
  upsertKnownSipa(sipa: KnownSipa): Promise<void>;
  getKnownSipa(depositAddress: string): Promise<KnownSipa | undefined>;
  listKnownSipas(): Promise<KnownSipa[]>;
  upsertPendingSipaSweep(sweep: PendingSipaSweep): Promise<void>;
  getPendingSipaSweep(id: string): Promise<PendingSipaSweep | undefined>;
  listPendingSipaSweeps(filter?: PendingSipaSweepFilter): Promise<PendingSipaSweep[]>;
  updatePendingSipaSweepRetry(target: PendingSipaSweepTarget, retry: PendingSipaSweepRetry): Promise<boolean>;
  deletePendingSipaSweepsForTarget(target: PendingSipaSweepTarget): Promise<boolean>;
  upsertWithdrawalJob(job: WithdrawalJob): Promise<void>;
  getWithdrawalJob(id: string): Promise<WithdrawalJob | undefined>;
  claimNextWithdrawalJob(workerId: string, leaseTtlMs: number, now?: Date): Promise<WithdrawalJob | undefined>;
  releaseWithdrawalJob(id: string, workerId: string): Promise<boolean>;
  updateWithdrawalJobStatus(id: string, status: WithdrawalJobStatus): Promise<boolean>;
  upsertTxAttempt(attempt: TxAttempt): Promise<void>;
  listTxAttempts(key: Pick<TxAttempt, 'jobKind' | 'jobId'>): Promise<TxAttempt[]>;
}
