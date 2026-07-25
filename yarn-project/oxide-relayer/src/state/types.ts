import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { IL1TxStore } from '@aztec/ethereum/l1-tx-utils';
import type { Buffer32 } from '@aztec/foundation/buffer';
import type { EthAddress } from '@aztec/foundation/eth-address';

import type { PortalContext } from '@oxide/atlatl-oxide/types.js';
import type { WithdrawalJobStore } from '@oxide/atlatl-oxide/withdrawal_store.js';

import type { Hex } from 'viem';

/** Last observed reason a SIPA sweep stayed pending after a retry check. */
export const PENDING_SIPA_SWEEP_REASONS = ['unprofitable', 'gas_too_high', 'screening_error'] as const;
export type PendingSIPASweepReason = (typeof PENDING_SIPA_SWEEP_REASONS)[number];

/** What made a SIPA/token target worth rechecking. */
export const SIPA_SWEEP_TRIGGER_SOURCES = ['balance', 'transfer'] as const;
export type SIPASweepTriggerSource = (typeof SIPA_SWEEP_TRIGGER_SOURCES)[number];

/** Stable cursor `source` key for each watched log stream. */
export const LogCursorSources = {
  sipaBroadcaster: 'sipaBroadcaster',
  l1TransferDiscovery: 'l1TransferDiscovery',
  l1OperationBroadcaster: 'l1OperationBroadcaster',
} as const;
export type LogCursorSource = (typeof LogCursorSources)[keyof typeof LogCursorSources];

/** Last observed reason an L1 operation stayed pending after a retry check. */
export const PENDING_L1_OPERATION_REASONS = ['unprofitable', 'gas_too_high', 'simulation_reverted'] as const;
export type PendingL1OperationReason = (typeof PENDING_L1_OPERATION_REASONS)[number];

/**
 * Terminal statuses stay in the table so a re-scan of the L2 broadcast log cannot resurrect an operation that was
 * already executed or given up on.
 */
export const L1_OPERATION_STATUSES = ['pending', 'executed', 'dropped'] as const;
export type L1OperationStatus = (typeof L1_OPERATION_STATUSES)[number];

/**
 * Last fully-processed block of one log stream, keyed by `(source, networkName, address)`. Intra-block precision is
 * unnecessary because discovered work is upserted idempotently, so re-scanning a block on restart only re-applies work
 * that already exists.
 *
 * `updatedAt` moves only when the stored block advances; `lastPolledAt` moves on every poll, so it separates an idle
 * stream from a dead watcher.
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

/** SIPA discovered from the SIPA broadcast log. */
export interface KnownSIPA {
  registry: EthAddress;
  sipaBroadcaster: AztecAddress;
  l2LogId: string;
  resolver?: EthAddress;
  recipientCommitment: Buffer32;
  recoveryAddress: EthAddress;
  rollupVersion: bigint;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
  resweepable: boolean;
  retiredAt?: Date;
  sipa: EthAddress;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * One pending sweep target, keyed by `(sipa, token)` because a SIPA sweep drains the whole token balance regardless of
 * which transfer or balance check made the target visible. Balances, rewards, gas estimates, and profitability are
 * loaded from chain each time the relayer evaluates the sweep, never stored.
 */
export interface PendingSIPASweep {
  sipa: EthAddress;
  token: EthAddress;
  lastCheckedAt?: Date;
  nextCheckAt?: Date;
  lastReason?: PendingSIPASweepReason;
  createdAt?: Date;
  updatedAt?: Date;
}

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
}

/** Debug record of why a SIPA/token target was considered. Has no effect on sweep eligibility. */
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

/** Per sweep-target link to the in-flight L1TxState. */
export interface DepositTxLink {
  sipa: EthAddress;
  token: EthAddress;
  account: string;
  /** L1TxState.id assigned at send time. */
  stateId: number;
  txHash: Hex;
  submittedAt: Date;
}

export interface DepositTxLinkTarget {
  sipa: EthAddress;
  token: EthAddress;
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
}

/** Per-operation link to the in-flight L1TxState. */
export interface L1OperationTxLink {
  operationId: Hex;
  account: string;
  /** L1TxState.id assigned at send time. */
  stateId: number;
  txHash: Hex;
  submittedAt: Date;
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

/** Relayer operational state, including the L1TxUtils transaction state. */
export interface StateStore extends IL1TxStore {
  upsertL1Cursor(cursor: L1LogCursor): Promise<void>;
  getL1Cursor(key: Pick<L1LogCursor, 'source' | 'networkName' | 'address'>): Promise<L1LogCursor | undefined>;
  upsertL2Cursor(cursor: L2LogCursor): Promise<void>;
  getL2Cursor(key: Pick<L2LogCursor, 'source' | 'networkName' | 'address'>): Promise<L2LogCursor | undefined>;
  upsertKnownSIPA(sipa: KnownSIPA): Promise<void>;
  getKnownSIPA(sipa: EthAddress): Promise<KnownSIPA | undefined>;
  listKnownSIPAs(): Promise<KnownSIPA[]>;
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
  upsertDepositTxLink(link: DepositTxLink): Promise<void>;
  getDepositTxLink(target: DepositTxLinkTarget): Promise<DepositTxLink | undefined>;
  deleteDepositTxLink(target: DepositTxLinkTarget): Promise<boolean>;
  /** Insert-if-absent: terminal rows are never resurrected by a re-scan. */
  upsertPendingL1Operation(operation: PendingL1Operation): Promise<void>;
  getPendingL1Operation(operationId: Hex): Promise<PendingL1Operation | undefined>;
  hasL1OperationsForL2Tx(sipaBroadcaster: AztecAddress, l2TxHash: string): Promise<boolean>;
  listPendingL1Operations(filter?: PendingL1OperationFilter): Promise<PendingL1Operation[]>;
  updatePendingL1OperationRetry(operationId: Hex, retry: PendingL1OperationRetry): Promise<boolean>;
  setL1OperationStatus(operationId: Hex, status: L1OperationStatus): Promise<boolean>;
  upsertL1OperationTxLink(link: L1OperationTxLink): Promise<void>;
  getL1OperationTxLink(operationId: Hex): Promise<L1OperationTxLink | undefined>;
  deleteL1OperationTxLink(operationId: Hex): Promise<boolean>;
  // Write-through withdrawal job store for the withdrawal processor, keyed to the given portal contexts.
  createWithdrawalJobStore(portals: PortalContext[]): Promise<WithdrawalJobStore>;
}
