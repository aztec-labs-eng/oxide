import type { EthAddress } from '@aztec/foundation/eth-address';
import type { TxHash } from '@aztec/stdlib/tx';

import type { Hex } from 'viem';

/** Lifecycle of a SIPA: created → deposit observed → broadcast on L2. */
export enum SIPAState {
  /** No deposit token balance observed at the SIPA yet. */
  UNFUNDED = 'unfunded',
  /** A deposit token balance was observed at the SIPA. */
  FUNDED = 'funded',
  /** `broadcast_sipa_*` landed on L2. */
  BROADCASTED = 'broadcasted',
  BLOCKED = 'blocked',
  // Finalized is not a "real" state as when a SIPA's broadcast L2 tx is finalized we just drop the record.
  // FINALIZED = 'finalized',
}

/** Everything the watcher and broadcaster need to act on a single resolution, keyed by its SIPA. */
export type ResolutionRecord = {
  recipientCommitment: Hex;
  /** The BN254 scalar behind `recipientCommitment` (section 6.6); the broadcast reveals it to the recipient. */
  sharedSecretSalt: Hex;
  recoveryCommitment: Hex;
  recipientL2Address: Hex;
  rollupVersion: bigint;
  portal: EthAddress;
  sipa: EthAddress;
  day: number;
  nonce: number;
  sipaState: SIPAState;
  /** Hex string representation of the `broadcast_sipa_*` L2 tx hash */
  broadcastTxHash?: string;
};

/** Days to keep behind the current day before pruning stale nonce counters and never-funded resolutions. */
export const EXPIRATION_TIME_DAYS = 1;

const WATCHER_HEARTBEAT_MAX_AGE_POLLS = 10;

export function isWatcherReady(heartbeat: Date | undefined, pollIntervalMs: number, now = new Date()): boolean {
  return (
    heartbeat !== undefined && now.getTime() - heartbeat.getTime() <= WATCHER_HEARTBEAT_MAX_AGE_POLLS * pollIntervalMs
  );
}

/**
 * Shared state of the resolution lifecycle: per-(user, day) nonce counters, resolution records, the watcher's scan
 * cursor, and the pinned deposit-token set. Backed by LMDB (single-process dev/e2e) or Postgres (prod, shared between
 * the resolver host, and historically a separate gateway) — see {@link LmdbResolverStore} / {@link PgResolverStore}.
 */
export interface ResolverStore {
  /**
   * Allocates the next counter for `(node, day)`, starting at 0. The row pins `dayKeyId` on
   * creation and rejects an allocation under a different id, so a rotated `K_nonce_master` cannot reuse a day's
   * already-issued counters. A committed counter stays consumed if the resolution later fails.
   */
  allocateNonceCounter(node: Hex, day: number, dayKeyId: Hex): Promise<number>;

  /** Inserts a record as UNFUNDED — the lifecycle entry point; state then advances only via the flips/revert. */
  putResolution(record: Omit<ResolutionRecord, 'sipaState'>): Promise<void>;

  /** Moves the given SIPAs to FUNDED. Skips any that are unknown or already past UNFUNDED. */
  flipToFunded(sipas: EthAddress[]): Promise<void>;

  /**
   * Moves the given SIPA from FUNDED to BROADCASTED, recording the L2 broadcast tx hash. Returns false when the
   * record has already left FUNDED, so a second writer cannot overwrite the first one's tx hash.
   */
  flipToBroadcasted(sipa: EthAddress, broadcastTxHash: TxHash): Promise<boolean>;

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
   * Pins the deposit token set on first use and rejects any later change: blocks below the scan cursor were only
   * scanned for the initial tokens, and without a re-scan a newly added token's deposits would be missed.
   */
  assertDepositTokensUnchanged(tokens: EthAddress[]): Promise<void>;

  close(): Promise<void>;

  /** Drops nonce counters from days outside the retention window. Returns the number dropped. */
  pruneNonces(currentDay: number): Promise<number>;

  /** Drops a BROADCASTED SIPA whose broadcast L2 tx finalized. */
  pruneFinalized(sipa: EthAddress): Promise<void>;

  /** Drops resolutions that never got funded. Returns the number dropped. */
  pruneExpired(currentDay: number): Promise<number>;
}
