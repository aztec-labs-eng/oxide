import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { EthAddress } from '@aztec/foundation/eth-address';

import type { PortalContext } from '@oxide/atlatl-oxide/types.js';
import type { WithdrawalJobStore } from '@oxide/atlatl-oxide/withdrawal_store.js';
import type { L1OperationCondition, L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';

import type { Hex } from 'viem';

/** Stable `LogCursor.source` keys for each watched log stream. */
export const LogCursorSources = {
  l1OperationBroadcaster: 'l1OperationBroadcaster',
  l1OperationTransferDiscovery: 'l1OperationTransferDiscovery',
} as const;
export type LogCursorSource = (typeof LogCursorSources)[keyof typeof LogCursorSources];

/** Last observed reason an L1 operation stayed pending after a retry check. */
export const PENDING_L1_OPERATION_REASONS = ['unprofitable', 'simulation_reverted', 'screening_error'] as const;
export type PendingL1OperationReason = (typeof PENDING_L1_OPERATION_REASONS)[number];

export const L1_OPERATION_STATUSES = ['waiting', 'pending', 'executed', 'dropped', 'blocked'] as const;
export type L1OperationStatus = (typeof L1_OPERATION_STATUSES)[number];

export interface BaseLogCursor {
  source: LogCursorSource;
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

/**
 * An L1 operation recovered from a broadcast tx's public call arguments. Keyed by the content hash of
 * `(target, payoutToken, calldata)` so rebroadcasts collapse into one work item. A rebroadcast from a later L2
 * block reopens an `executed` or `dropped` row (a top-up asks for the same sweep again); a `blocked` row stays
 * blocked.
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
  /**
   * L1 block observed when the operation was discovered (or last reopened). It anchors the source-of-funds screen:
   * the funders of an address the operation drains are read from `lookback` blocks below it.
   */
  discoveryL1Block?: bigint;
  lastCheckedAt?: Date;
  nextCheckAt?: Date;
  /** When a waiting Balance operation's one-time `balanceOf` read ran; a set value stops it being read again. */
  lastBalanceCheckAt?: Date;
  lastReason?: PendingL1OperationReason;
  createdAt?: Date;
  updatedAt?: Date;
}

/** One waiting Balance operation and the `(token, recipient)` pair its condition names. */
export interface WaitingBalanceOperation {
  operationId: Hex;
  token: EthAddress;
  recipient: EthAddress;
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

/**
 * How far the source-of-funds screen has read the funders of one `(address, token)` an L1 operation drains.
 * `anchorBlock` is the discovery block of the first operation that drained it, the fixed start (less the
 * configured lookback) of the range the screen reads; a later anchor never replaces it, because a late anchor
 * reads a range that can miss the funding. `screenedThroughBlock` is a scan cursor held below the tip so a reorg
 * cannot strand a transfer above it; whether a funder is listed is decided from the sanctions list on each
 * screen, never from this mark.
 */
export interface ScreenedAddress {
  address: EthAddress;
  token: EthAddress;
  anchorBlock: bigint;
  screenedThroughBlock?: bigint;
}

/** Deployment-env manifest Oxide deployment coordinates persisted with relayer state. */
export interface RelayerDeployment {
  chainId: bigint;
  portal: string;
  l2Token: string;
  rollupVersion: bigint;
  sipaBroadcaster?: string;
}

/**
 * Relayer operational state.
 */
export interface StateStore {
  upsertL1Cursor(cursor: L1LogCursor): Promise<void>;
  getL1Cursor(key: Pick<L1LogCursor, 'source' | 'address'>): Promise<L1LogCursor | undefined>;
  upsertL2Cursor(cursor: L2LogCursor): Promise<void>;
  getL2Cursor(key: Pick<L2LogCursor, 'source' | 'address'>): Promise<L2LogCursor | undefined>;
  /**
   * Insert-if-absent, except that a broadcast from a later L2 block than the stored row reopens an `executed` or
   * `dropped` row as `pending` with a fresh retry budget. A re-scan of the same or an older broadcast changes
   * nothing, and a `blocked` row is never reopened.
   */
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
  /** Waiting Balance operations whose condition names `token` and one of `recipients`; one indexed lookup. */
  findWaitingBalanceOperations(token: EthAddress, recipients: EthAddress[]): Promise<WaitingBalanceOperation[]>;
  /** Waiting Balance operations whose one-time `balanceOf` read has not run yet, oldest first. */
  listUncheckedBalanceOperations(limit: number): Promise<WaitingBalanceOperation[]>;
  markL1OperationBalanceChecked(operationId: Hex): Promise<void>;
  /** `waiting` → `pending`, due immediately. False when the operation is not waiting. */
  markL1OperationPending(operationId: Hex): Promise<boolean>;
  updatePendingL1OperationRetry(operationId: Hex, retry: PendingL1OperationRetry): Promise<boolean>;
  setL1OperationStatus(operationId: Hex, status: L1OperationStatus): Promise<boolean>;
  getScreenedAddress(address: EthAddress, token: EthAddress): Promise<ScreenedAddress | undefined>;
  /** Records how far the funder screen has read `(address, token)`. The anchor is kept from the first record; the mark never moves backwards. */
  markAddressScreenedThrough(address: EthAddress, token: EthAddress, anchorBlock: bigint, block: bigint): Promise<void>;
  /** Adds funders of `(address, token)` to the set the screen re-checks against the sanctions list. Repeats are ignored. */
  recordAddressFunders(address: EthAddress, token: EthAddress, funders: EthAddress[]): Promise<void>;
  /** Every address known to have funded `address` in `token`. */
  listAddressFunders(address: EthAddress, token: EthAddress): Promise<EthAddress[]>;
  // Write-through withdrawal job store for the withdrawal processor, keyed to the given portal contexts.
  createWithdrawalJobStore(portals: PortalContext[]): Promise<WithdrawalJobStore>;
}
