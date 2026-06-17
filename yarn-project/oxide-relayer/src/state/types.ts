import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { EthAddress } from '@aztec/foundation/eth-address';

/** Lifecycle states for jobs discovered from public logs. */
export const JOB_STATUSES = ['queued', 'deferred', 'submitted', 'confirmed', 'skipped', 'failed'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export type DepositJobStatus = JobStatus;
export type WithdrawalJobStatus = JobStatus;

/** Distinguishes job tables that share transaction-attempt tracking. */
export const JOB_KINDS = ['deposit', 'withdrawal'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** Lifecycle states for L1 transaction attempts made for a job. */
export const TX_ATTEMPT_STATUSES = ['pending', 'confirmed', 'replaced', 'reverted', 'dropped'] as const;
export type TxAttemptStatus = (typeof TX_ATTEMPT_STATUSES)[number];

/**
 * Per-stream log cursor. The `(source, networkName, address)` tuple is the stable key.
 *
 * The cursor records the last fully-processed block for a stream; intra-block precision is unnecessary because
 * jobs are upserted idempotently, so re-scanning a block on restart only re-applies work that already exists.
 * `address` is domain-typed: an `EthAddress` for L1 streams, an `AztecAddress` for L2 streams.
 *
 * Two timestamps with distinct meanings:
 * - `updatedAt`: when the stored block last advanced. Basis for staleness, not liveness.
 * - `lastPolledAt`: when the stream was last polled, even if the head did not move. The watcher heartbeat; a quiet
 *   chain keeps bumping it while a dead watcher does not, which is what separates "idle" from "stuck".
 */
export interface BaseLogCursor {
  source: string;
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

/** Persistent deposit work item. Big integer fields are stored as decimal strings by adapters. */
export interface DepositJob {
  id: string;
  sipaRegistry: string;
  l2Publisher: string;
  l2LogId: string;
  resolver?: string;
  recipientHash: string;
  recoveryAddress: string;
  rollupVersion: bigint;
  depositPool: string;
  subsidyManager: string;
  depositAddress: string;
  /** Input token swept from the SIPA, passed to `sweep(token, relayer)`. */
  token: string;
  /** Token `expectedReward` is denominated in. Differs from `token` only for pools that swap before portalling. */
  rewardToken?: string;
  balance: bigint;
  expectedReward: bigint;
  status: DepositJobStatus;
  createdAt?: Date;
  updatedAt?: Date;
  leasedBy?: string;
  leaseExpiresAt?: Date;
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

/** One submitted L1 transaction for a job. Multiple attempts can exist for replacement/retry flows. */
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
  upsertDepositJob(job: DepositJob): Promise<void>;
  getDepositJob(id: string): Promise<DepositJob | undefined>;
  claimNextDepositJob(workerId: string, leaseTtlMs: number, now?: Date): Promise<DepositJob | undefined>;
  releaseDepositJob(id: string, workerId: string): Promise<boolean>;
  updateDepositJobStatus(id: string, status: DepositJobStatus): Promise<boolean>;
  upsertWithdrawalJob(job: WithdrawalJob): Promise<void>;
  getWithdrawalJob(id: string): Promise<WithdrawalJob | undefined>;
  claimNextWithdrawalJob(workerId: string, leaseTtlMs: number, now?: Date): Promise<WithdrawalJob | undefined>;
  releaseWithdrawalJob(id: string, workerId: string): Promise<boolean>;
  updateWithdrawalJobStatus(id: string, status: WithdrawalJobStatus): Promise<boolean>;
  upsertTxAttempt(attempt: TxAttempt): Promise<void>;
  listTxAttempts(key: Pick<TxAttempt, 'jobKind' | 'jobId'>): Promise<TxAttempt[]>;
}
