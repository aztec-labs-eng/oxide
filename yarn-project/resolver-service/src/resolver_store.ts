import { EthAddress } from '@aztec/foundation/eth-address';
import type { TxHash } from '@aztec/stdlib/tx';

import type { Hex } from 'viem';

/** Lifecycle of a SIPA: created → deposit observed → broadcast on L2. */
export enum SIPAState {
  /** No deposit token balance observed at the SIPA yet. */
  UNFUNDED = 'unfunded',
  /** A deposit token balance was observed at the SIPA. */
  FUNDED = 'funded',
  /** `broadcast_sipa` landed on L2. */
  BROADCASTED = 'broadcasted',
  BLOCKED = 'blocked',
  // Finalized is not a "real" state as when a SIPA's broadcast L2 tx is finalized we just drop the record.
  // FINALIZED = 'finalized',
}

/** Everything the watcher and broadcaster need to act on a single resolution, keyed by its SIPA. */
export type ResolutionRecord = {
  recipientCommitment: Hex;
  sharedSecretSalt: Hex;
  recoveryAddress: EthAddress;
  recipientL2Address: Hex;
  rollupVersion: bigint;
  depositPool: EthAddress;
  depositFeeStore: EthAddress;
  sipa: EthAddress;
  day: number;
  nonce: number;
  sipaState: SIPAState;
  /** Hex string representation of the `broadcast_sipa` L2 tx hash */
  broadcastTxHash?: string;
};

/**
 * One interim proof made ahead of a resolve. The row holds everything a resolve returns, but it is not a watcher
 * record: the deposit scan only sees it after {@link ResolverStore.popCachedProof} activates it. `pending` marks a
 * slot a prover claimed and has not filled; `ready` marks a row a gateway may serve.
 */
export type CachedProof = {
  key: CachedProofKey;
  state: 'pending' | 'ready';
  /** Absent while the row is `pending`. */
  nonce?: number;
  /** Absent while the row is `pending`. */
  record?: Omit<ResolutionRecord, 'sipaState'>;
  /** The ABI-encoded resolve response, absent while the row is `pending`. */
  response?: Hex;
  claimedAt: Date;
};

/** Address of one cache row: the user, the UTC day the proof is valid for, its registry context, and the slot. */
export type CachedProofKey = {
  userAddress: Hex;
  day: number;
  /** Hash of the registry values the proof and the SIPA depend on; a registry change makes the row unservable. */
  contextHash: Hex;
  slot: number;
};

/**
 * Cache rows a user holds per day. One row is enough: a served row is refilled by the job the pop posts, and the
 * sweep refills what pops miss.
 */
export const CACHED_PROOF_SLOTS_PER_DAY = 1;

/**
 * A claimed but unfilled slot is retried after this long, so a prover that died mid-proof does not hold it.
 *
 * It MUST stay below the job queue's visibility timeout. Above it, a redelivered job finds its own failed claim still
 * pending, skips the slot, and reports success — the delivery is then deleted and nothing reaches the dead-letter
 * queue. Two minutes clears the prover's own 60 s function timeout and sits well under the 360 s visibility timeout.
 */
export const CACHED_PROOF_CLAIM_TIMEOUT_MS = 2 * 60 * 1000;

/** A user the registry ingest has seen, with the L1 block its `NameClaimed` log was in. */
export type KnownUser = {
  userAddress: Hex;
  seenBlock: bigint;
};

/** A resolution record in a form both backends can store as plain JSON. */
export type ResolutionRecordJson = Omit<
  ResolutionRecord,
  'sipaState' | 'recoveryAddress' | 'depositPool' | 'depositFeeStore' | 'sipa' | 'rollupVersion'
> & {
  recoveryAddress: string;
  depositPool: string;
  depositFeeStore: string;
  sipa: string;
  /** Decimal string: JSON carries no bigint. */
  rollupVersion: string;
};

export function resolutionToJson(record: Omit<ResolutionRecord, 'sipaState'>): ResolutionRecordJson {
  return {
    ...record,
    recoveryAddress: record.recoveryAddress.toString(),
    depositPool: record.depositPool.toString(),
    depositFeeStore: record.depositFeeStore.toString(),
    sipa: record.sipa.toString(),
    rollupVersion: record.rollupVersion.toString(),
  };
}

export function resolutionFromJson(json: ResolutionRecordJson): Omit<ResolutionRecord, 'sipaState'> {
  return {
    ...json,
    recoveryAddress: EthAddress.fromString(json.recoveryAddress),
    depositPool: EthAddress.fromString(json.depositPool),
    depositFeeStore: EthAddress.fromString(json.depositFeeStore),
    sipa: EthAddress.fromString(json.sipa),
    rollupVersion: BigInt(json.rollupVersion),
  };
}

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
   * Pins the deposit token set on first use and rejects any later change: blocks below the scan cursor were only
   * scanned for the initial tokens, and without a re-scan a newly added token's deposits would be missed.
   */
  assertDepositTokensUnchanged(tokens: EthAddress[]): Promise<void>;

  close(): Promise<void>;

  /** Drops nonce counters from days outside the retention window. Returns the number dropped. */
  pruneNonces(currentDay: number): Promise<number>;

  /** Drops a BROADCASTED SIPA whose broadcast L2 tx finalized. */
  pruneFinalized(sipa: EthAddress): Promise<void>;

  /**
   * Drops resolutions that never got funded, and cache rows outside the same window. Returns the number of
   * resolutions dropped; expired cache rows are not counted, because they were never a watched SIPA.
   */
  pruneExpired(currentDay: number): Promise<number>;

  // PROOF CACHE

  /**
   * Claims one cache slot for a prover. Returns false when a live row already holds the slot, so duplicate job
   * deliveries and overlapping triggers cost one store round trip and no proof. A `pending` row older than
   * {@link CACHED_PROOF_CLAIM_TIMEOUT_MS} is reclaimed.
   */
  claimCachedProofSlot(key: CachedProofKey): Promise<boolean>;

  /**
   * Fills a claimed slot with the proved resolution. The row is servable from here on. Returns false when no pending
   * row holds the slot any more — the claim was reclaimed and re-proved by another prover, so this proof is dropped.
   */
  fillCachedProof(
    key: CachedProofKey,
    nonce: number,
    record: Omit<ResolutionRecord, 'sipaState'>,
    response: Hex,
  ): Promise<boolean>;

  /**
   * Takes one ready row for `(user, day, contextHash)` and activates it: the row is deleted and its resolution is
   * inserted in one transaction, so a served SIPA is always watched and an unserved row never enters the deposit
   * scan. Returns the encoded response, or undefined when no ready row matches.
   */
  popCachedProof(userAddress: Hex, day: number, contextHash: Hex): Promise<Hex | undefined>;

  /** Reads one cache row. For tests and diagnostics. */
  getCachedProof(key: CachedProofKey): Promise<CachedProof | undefined>;

  /** Records users the registry ingest saw. Existing rows keep the block they were first seen at. */
  upsertKnownUsers(users: KnownUser[]): Promise<void>;

  /** One page of known users in address order, after `after` (from the start when absent). */
  pageKnownUsers(after: Hex | undefined, limit: number): Promise<Hex[]>;

  /** Known users with no ready cache row for `day`. Feeds the proof-cache backlog gauge. */
  countUsersWithoutCachedProof(day: number): Promise<number>;

  setRegistryCursor(block: bigint, hash: Hex): Promise<void>;

  /** The registration-scan cursor, or undefined before the first scan. */
  getRegistryCursor(): Promise<{ block: bigint; hash: Hex } | undefined>;

  setSweepCursor(day: number, afterUser: Hex | undefined): Promise<void>;

  /** The sweep cursor, or undefined before the first sweep. */
  getSweepCursor(): Promise<{ day: number; afterUser?: Hex } | undefined>;
}
