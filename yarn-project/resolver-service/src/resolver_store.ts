import type { EthAddress } from '@aztec/foundation/eth-address';
import type { TxHash } from '@aztec/stdlib/tx';

import type { BlockRef } from '@oxide/watcher-lib/cursor';

import type { Hex } from 'viem';

/** Lifecycle of a SIPA: created → deposit observed → broadcast on L2. */
export enum SIPAState {
  /** No deposit token balance observed at the SIPA yet. */
  UNFUNDED = 'unfunded',
  /** A deposit token balance was observed at the SIPA. */
  FUNDED = 'funded',
  /** The broadcast landed on L2. */
  BROADCASTED = 'broadcasted',
  BLOCKED = 'blocked',
  // Finalized is not a "real" state as when a SIPA's broadcast L2 tx is finalized we just drop the record.
  // FINALIZED = 'finalized',
}

/** Everything the watcher and broadcaster need to act on a single resolution, keyed by its SIPA. */
export type ResolutionRecord = {
  recipientCommitment: Hex;
  sharedSecretSalt: Hex;
  recoveryCommitment: Hex;
  recipientL2Address: Hex;
  rollupVersion: bigint;
  portal: EthAddress;
  sipa: EthAddress;
  day: number;
  nonce: number;
  sipaState: SIPAState;
  broadcastTxHash?: string;
};

/** Days to keep behind the current day before pruning stale nonce counters and never-funded resolutions. */
export const EXPIRATION_TIME_DAYS = 1;

const WATCHER_HEARTBEAT_MAX_AGE_POLLS = 10;

/** The pin form of a deposit token set: lowercase addresses in sorted order. */
export function depositTokenKeys(tokens: EthAddress[]): string[] {
  return tokens.map(t => t.toString()).sort();
}

/**
 * True when `configured` adds tokens to `pinned`, false when the two sets are equal. Throws when `configured` removes
 * a pinned token.
 */
export function addsDepositTokens(pinned: string[], configured: string[]): boolean {
  if (!pinned.every(token => configured.includes(token))) {
    throw new Error(
      `deposit tokens changed from [${pinned.join(', ')}] to [${configured.join(', ')}]: a pinned token cannot be removed`,
    );
  }
  return configured.length > pinned.length;
}

export function isWatcherReady(heartbeat: Date | undefined, pollIntervalMs: number, now = new Date()): boolean {
  return (
    heartbeat !== undefined && now.getTime() - heartbeat.getTime() <= WATCHER_HEARTBEAT_MAX_AGE_POLLS * pollIntervalMs
  );
}

/**
 * Shared state of the resolution lifecycle: per-(user, day) nonce counters, resolution records, the watcher's scan
 * cursor, and the pinned deposit-token set. Backed by LMDB (single-process dev/e2e) or Postgres (prod, shared between
 * the gateway fleet and the watcher) — see {@link LmdbResolverStore} / {@link PgResolverStore}.
 */
export interface ResolverStore {
  /** Allocates the next nonce for `(userIdentifier, day)`, starting at 0. */
  nextNonce(userIdentifier: Hex, day: number): Promise<number>;

  /** Inserts a record as UNFUNDED — the lifecycle entry point; state then advances only via the flips/revert. */
  putResolution(record: Omit<ResolutionRecord, 'sipaState'>): Promise<void>;

  /** Moves the given SIPAs to FUNDED. Skips any that are unknown or already past UNFUNDED. */
  flipToFunded(sipas: EthAddress[]): Promise<void>;

  /** Moves the given SIPA to BROADCASTED, recording the L2 broadcast tx hash. */
  flipToBroadcasted(sipa: EthAddress, broadcastTxHash: TxHash): Promise<void>;

  /** Reverts a BROADCASTED resolution whose broadcast L2 tx dropped back to FUNDED. */
  revertToFunded(sipa: EthAddress): Promise<void>;

  getResolution(sipa: EthAddress): Promise<ResolutionRecord | undefined>;

  blockResolution(sipa: EthAddress): Promise<void>;

  getUnfundedSIPAs(): Promise<EthAddress[]>;

  getFundedResolutions(): Promise<ResolutionRecord[]>;

  getBroadcastedResolutions(): Promise<ResolutionRecord[]>;

  /** Counts resolutions per lifecycle state; states with no rows are absent. Feeds the resolutions gauge. */
  countResolutionsByState(): Promise<Partial<Record<SIPAState, number>>>;

  setLastScannedBlock(block: bigint, hash: Hex): Promise<void>;

  /** The scan cursor, or undefined before the first completed poll. */
  getLastScannedBlock(): Promise<{ block: bigint; hash: Hex } | undefined>;

  setWatcherHeartbeat(at: Date): Promise<void>;

  getWatcherHeartbeat(): Promise<Date | undefined>;

  /**
   * Pins the deposit token set on first use. An equal set changes nothing. A set that adds tokens replaces the pin
   * and, if a resolution is unfunded, moves the scan cursor back to `rescanFrom(oldest unfunded day)` when that block
   * is below the cursor: the blocks below the cursor were scanned only for the pinned tokens. The pin and the cursor
   * change together or not at all. A set that removes a token is rejected.
   */
  pinDepositTokens(tokens: EthAddress[], rescanFrom: (oldestUnfundedDay: number) => Promise<BlockRef>): Promise<void>;

  close(): Promise<void>;

  /** Drops nonce counters from days outside the retention window. Returns the number dropped. */
  pruneNonces(currentDay: number): Promise<number>;

  /** Drops a BROADCASTED SIPA whose broadcast L2 tx finalized. */
  pruneFinalized(sipa: EthAddress): Promise<void>;

  /** Drops resolutions that never got funded. Returns the number dropped. */
  pruneExpired(currentDay: number): Promise<number>;
}
