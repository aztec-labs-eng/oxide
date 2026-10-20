import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { TxHash } from '@aztec-labs/stdlib/tx';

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
  /** The forwarding table the SIPA address commits to. Undefined on a record written before the table, which named
   *  one portal. */
  forwardingTable?: EthAddress;
  sipa: EthAddress;
  day: number;
  nonce: number;
  sipaState: SIPAState;
  broadcastTxHash?: string;
  /** When the watcher first saw the SIPA funded. A dropped broadcast keeps it. */
  fundedAt?: Date;
  /** Failed broadcast attempts. Absent when zero. */
  broadcastAttempts?: number;
  lastBroadcastError?: string;
};

/** The funded resolutions that wait for a broadcast. */
export type FundedBacklog = {
  oldestFundedAt?: Date;
  /** Funded resolutions with `fundedAt` before the cutoff. */
  stuck: number;
};

/** The longest broadcast error that the store keeps. */
export const MAX_BROADCAST_ERROR_LENGTH = 1000;

/** Days to keep behind the current day before pruning stale nonce counters and never-funded resolutions. */
export const EXPIRATION_TIME_DAYS = 1;

const WATCHER_HEARTBEAT_MAX_AGE_POLLS = 10;

/**
 * The tokens of `configured` that `pinned` lacks, both as sorted address strings. Throws when `configured` drops a
 * pinned token: the watcher would stop seeing deposits of it.
 */
export function grownDepositTokens(pinned: string[] | undefined, configured: string[]): string[] {
  if (!pinned) {
    return configured;
  }
  const removed = pinned.filter(token => !configured.includes(token));
  if (removed.length > 0) {
    throw new Error(`deposit tokens ${removed.join(', ')} were removed from [${pinned.join(', ')}]`);
  }
  return configured.filter(token => !pinned.includes(token));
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

  /** Moves the given SIPAs to FUNDED at `fundedAt`. Skips any that are unknown or already past UNFUNDED. */
  flipToFunded(sipas: EthAddress[], fundedAt: Date): Promise<void>;

  /** Moves the given SIPA to BROADCASTED, recording the L2 broadcast tx hash. */
  flipToBroadcasted(sipa: EthAddress, broadcastTxHash: TxHash): Promise<void>;

  /** Reverts a BROADCASTED resolution whose broadcast L2 tx dropped back to FUNDED. */
  revertToFunded(sipa: EthAddress): Promise<void>;

  getResolution(sipa: EthAddress): Promise<ResolutionRecord | undefined>;

  blockResolution(sipa: EthAddress): Promise<void>;

  /** Counts a failed broadcast of the SIPA and keeps its error, truncated to {@link MAX_BROADCAST_ERROR_LENGTH}. */
  recordBroadcastFailure(sipa: EthAddress, error: string): Promise<void>;

  getUnfundedSIPAs(): Promise<EthAddress[]>;

  getFundedResolutions(): Promise<ResolutionRecord[]>;

  getBroadcastedResolutions(): Promise<ResolutionRecord[]>;

  /** Counts resolutions per lifecycle state; states with no rows are absent. Feeds the resolutions gauge. */
  countResolutionsByState(): Promise<Partial<Record<SIPAState, number>>>;

  /** The FUNDED resolutions and how many were funded before `stuckBefore`. Feeds the funded age gauges. */
  getFundedBacklog(stuckBefore: Date): Promise<FundedBacklog>;

  setLastScannedBlock(block: bigint, hash: Hex): Promise<void>;

  /** The scan cursor, or undefined before the first completed poll. */
  getLastScannedBlock(): Promise<{ block: bigint; hash: Hex } | undefined>;

  setWatcherHeartbeat(at: Date): Promise<void>;

  getWatcherHeartbeat(): Promise<Date | undefined>;

  /**
   * Pins the deposit token set on first use. A later set may add tokens but not remove one, and the pin grows to it.
   * Returns the tokens that this call added. Blocks below the scan cursor were only scanned for the earlier tokens, so
   * a transfer of an added token below the cursor is not in the transfer index.
   */
  pinDepositTokens(tokens: EthAddress[]): Promise<EthAddress[]>;

  close(): Promise<void>;

  /** Drops nonce counters from days outside the retention window. Returns the number dropped. */
  pruneNonces(currentDay: number): Promise<number>;

  /** Drops a BROADCASTED SIPA whose broadcast L2 tx finalized. */
  pruneFinalized(sipa: EthAddress): Promise<void>;

  /** Drops resolutions that never got funded. Returns the number dropped. */
  pruneExpired(currentDay: number): Promise<number>;
}
