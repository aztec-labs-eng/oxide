import { EthAddress } from '@aztec/foundation/eth-address';
import type { AztecAsyncMap, AztecAsyncSingleton } from '@aztec/kv-store';
import { type AztecLMDBStoreV2, openStoreAt, openTmpStore } from '@aztec/kv-store/lmdb-v2';
import { TxHash } from '@aztec/stdlib/tx';

import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import type { Hex } from 'viem';

import {
  CACHED_PROOF_CLAIM_TIMEOUT_MS,
  type CachedProof,
  type CachedProofKey,
  EXPIRATION_TIME_DAYS,
  type KnownUser,
  type ResolutionRecord,
  type ResolutionRecordJson,
  type ResolverStore,
  SIPAState,
  resolutionFromJson,
  resolutionToJson,
} from './resolver_store.js';

type StoredResolutionRecord = Omit<ResolutionRecord, 'sipa' | 'recoveryAddress' | 'depositPool' | 'depositFeeStore'> & {
  sipa: string;
  recoveryAddress: string;
  depositPool: string;
  depositFeeStore: string;
};

function resolutionFromStored(stored: StoredResolutionRecord): ResolutionRecord {
  return {
    ...stored,
    sipa: EthAddress.fromString(stored.sipa),
    recoveryAddress: EthAddress.fromString(stored.recoveryAddress),
    depositPool: EthAddress.fromString(stored.depositPool),
    depositFeeStore: EthAddress.fromString(stored.depositFeeStore),
  };
}

function resolutionToStored(record: ResolutionRecord): StoredResolutionRecord {
  return {
    ...record,
    sipa: record.sipa.toString(),
    recoveryAddress: record.recoveryAddress.toString(),
    depositPool: record.depositPool.toString(),
    depositFeeStore: record.depositFeeStore.toString(),
  };
}

/** A cache row as it sits in LMDB: the record is JSON so both backends store the same shape. */
type StoredCachedProof = {
  key: CachedProofKey;
  state: 'pending' | 'ready';
  nonce?: number;
  record?: ResolutionRecordJson;
  response?: Hex;
  claimedAt: number;
};

/** Cache rows are keyed by their four-part address, ordered so a day prefix scan stays cheap. */
function cacheKey(key: CachedProofKey): string {
  return `${key.userAddress}:${key.day}:${key.contextHash}:${key.slot}`;
}

function cachedProofFromStored(stored: StoredCachedProof): CachedProof {
  return {
    key: stored.key,
    state: stored.state,
    claimedAt: new Date(stored.claimedAt),
    ...(stored.nonce === undefined ? {} : { nonce: stored.nonce }),
    ...(stored.record === undefined ? {} : { record: resolutionFromJson(stored.record) }),
    ...(stored.response === undefined ? {} : { response: stored.response }),
  };
}

/** LMDB-backed {@link ResolverStore}: single-process state for dev/e2e and the `all` mode. */
export class LmdbResolverStore implements ResolverStore {
  private constructor(
    private readonly store: AztecLMDBStoreV2,
    private readonly nonces: AztecAsyncMap<string, number>,
    private readonly resolutions: AztecAsyncMap<string, StoredResolutionRecord>,
    private readonly lastScannedBlock: AztecAsyncSingleton<{ block: number; hash: Hex }>,
    private readonly watcherHeartbeat: AztecAsyncSingleton<number>,
    private readonly depositTokens: AztecAsyncSingleton<string[]>,
    private readonly cachedProofs: AztecAsyncMap<string, StoredCachedProof>,
    private readonly knownUsers: AztecAsyncMap<string, string>,
    private readonly registryCursor: AztecAsyncSingleton<{ block: string; hash: Hex }>,
    private readonly sweepCursor: AztecAsyncSingleton<{ day: number; afterUser?: Hex }>,
  ) {}

  static #wrap(store: AztecLMDBStoreV2): LmdbResolverStore {
    return new LmdbResolverStore(
      store,
      store.openMap('nonces'),
      store.openMap('resolutions'),
      store.openSingleton('last_scanned_block'),
      store.openSingleton('watcher_heartbeat'),
      store.openSingleton('deposit_tokens'),
      store.openMap('cached_proofs'),
      store.openMap('known_users'),
      store.openSingleton('registry_cursor'),
      store.openSingleton('sweep_cursor'),
    );
  }

  static async open(dataDir: string): Promise<LmdbResolverStore> {
    return LmdbResolverStore.#wrap(await openStoreAt(dataDir));
  }

  /** Ephemeral store for tests. */
  static async openEphemeral(): Promise<LmdbResolverStore> {
    return LmdbResolverStore.#wrap(await openTmpStore('resolver-service', true));
  }

  nextNonce(userIdentifier: Hex, day: number): Promise<number> {
    const key = `${userIdentifier}:${day}`;
    // The read-modify-write runs in one store transaction so concurrent gateway requests for the same key can't be
    // handed the same nonce — duplicates would derive the same SIPA, colliding two resolutions on one SIPA
    // and breaking unlinkability.
    return this.store.transactionAsync(async () => {
      const current = (await this.nonces.getAsync(key)) ?? 0;
      if (current >= MAX_NONCE) {
        throw new Error(`nonce space exhausted for ${key}`);
      }
      await this.nonces.set(key, current + 1);
      return current;
    });
  }

  async putResolution(record: Omit<ResolutionRecord, 'sipaState'>): Promise<void> {
    await this.#writeResolution({ ...record, sipaState: SIPAState.UNFUNDED });
  }

  async #writeResolution(record: ResolutionRecord): Promise<void> {
    const stored = resolutionToStored(record);
    await this.resolutions.set(stored.sipa, stored);
  }

  async flipToFunded(sipas: EthAddress[]): Promise<void> {
    for (const sipa of sipas) {
      const record = await this.getResolution(sipa);
      if (record?.sipaState === SIPAState.UNFUNDED) {
        await this.#writeResolution({ ...record, sipaState: SIPAState.FUNDED });
      }
    }
  }

  async flipToBroadcasted(sipa: EthAddress, broadcastTxHash: TxHash): Promise<void> {
    const record = await this.getResolution(sipa);
    if (!record) {
      // Only funded SIPAs are broadcast and funded SIPAs are never deleted, so a missing record here is a bug.
      throw new Error(`flipToBroadcasted: no resolution for sipa ${sipa}`);
    }
    await this.#writeResolution({
      ...record,
      sipaState: SIPAState.BROADCASTED,
      broadcastTxHash: broadcastTxHash.toString(),
    });
  }

  async revertToFunded(sipa: EthAddress): Promise<void> {
    const record = await this.getResolution(sipa);
    // Only BROADCASTED SIPAs are reverted and they are never deleted, so anything else here is a bug.
    if (record?.sipaState !== SIPAState.BROADCASTED) {
      throw new Error(`revertToFunded: SIPA ${sipa} is not in BROADCASTED state (got ${record?.sipaState})`);
    }
    const { broadcastTxHash: _drop, ...rest } = record;
    await this.#writeResolution({ ...rest, sipaState: SIPAState.FUNDED });
  }

  async getResolution(sipa: EthAddress): Promise<ResolutionRecord | undefined> {
    const stored = await this.resolutions.getAsync(sipa.toString());
    return stored ? resolutionFromStored(stored) : undefined;
  }

  async blockResolution(sipa: EthAddress): Promise<void> {
    const record = await this.getResolution(sipa);
    if (record?.sipaState !== SIPAState.FUNDED) {
      throw new Error(`blockResolution: SIPA ${sipa} is not in FUNDED state (got ${record?.sipaState})`);
    }
    await this.#writeResolution({ ...record, sipaState: SIPAState.BLOCKED });
  }

  async #deleteResolution(sipa: EthAddress): Promise<void> {
    await this.resolutions.delete(sipa.toString());
  }

  async #resolutionsInState(state: SIPAState): Promise<ResolutionRecord[]> {
    const out: ResolutionRecord[] = [];
    for await (const stored of this.resolutions.valuesAsync()) {
      if (stored.sipaState === state) {
        out.push(resolutionFromStored(stored));
      }
    }
    return out;
  }

  async getUnfundedSIPAs(): Promise<EthAddress[]> {
    return (await this.#resolutionsInState(SIPAState.UNFUNDED)).map(r => r.sipa);
  }

  async countResolutionsByState(): Promise<Partial<Record<SIPAState, number>>> {
    const counts: Partial<Record<SIPAState, number>> = {};
    for await (const stored of this.resolutions.valuesAsync()) {
      counts[stored.sipaState as SIPAState] = (counts[stored.sipaState as SIPAState] ?? 0) + 1;
    }
    return counts;
  }

  getFundedResolutions(): Promise<ResolutionRecord[]> {
    return this.#resolutionsInState(SIPAState.FUNDED);
  }

  getBroadcastedResolutions(): Promise<ResolutionRecord[]> {
    return this.#resolutionsInState(SIPAState.BROADCASTED);
  }

  async setLastScannedBlock(block: bigint, hash: Hex): Promise<void> {
    await this.lastScannedBlock.set({ block: Number(block), hash });
  }

  async getLastScannedBlock(): Promise<{ block: bigint; hash: Hex } | undefined> {
    const cursor = await this.lastScannedBlock.getAsync();
    return cursor ? { block: BigInt(cursor.block), hash: cursor.hash } : undefined;
  }

  async setWatcherHeartbeat(at: Date): Promise<void> {
    await this.watcherHeartbeat.set(at.getTime());
  }

  async getWatcherHeartbeat(): Promise<Date | undefined> {
    const timestamp = await this.watcherHeartbeat.getAsync();
    return timestamp === undefined ? undefined : new Date(timestamp);
  }

  async assertDepositTokensUnchanged(tokens: EthAddress[]): Promise<void> {
    const configured = tokens.map(t => t.toString()).sort();
    const pinned = await this.depositTokens.getAsync();
    if (!pinned) {
      await this.depositTokens.set(configured);
      return;
    }
    if (pinned.join(',') !== configured.join(',')) {
      throw new Error(`deposit tokens changed from [${pinned.join(', ')}] to [${configured.join(', ')}]`);
    }
  }

  async close(): Promise<void> {
    await this.store.close();
  }

  // PRUNE RELATED FUNCTIONALITY FOLLOWS

  async pruneNonces(currentDay: number): Promise<number> {
    const threshold = currentDay - EXPIRATION_TIME_DAYS;
    let dropped = 0;
    for await (const key of this.nonces.keysAsync()) {
      if (Number(key.slice(key.lastIndexOf(':') + 1)) < threshold) {
        await this.nonces.delete(key);
        dropped++;
      }
    }
    return dropped;
  }

  async pruneFinalized(sipa: EthAddress): Promise<void> {
    const record = await this.getResolution(sipa);
    // Only BROADCASTED SIPAs finalize and they are never deleted otherwise, so anything else here is a bug.
    if (record?.sipaState !== SIPAState.BROADCASTED) {
      throw new Error(`pruneFinalized: SIPA ${sipa} is not in BROADCASTED state (got ${record?.sipaState})`);
    }
    await this.#deleteResolution(sipa);
  }

  async pruneExpired(currentDay: number): Promise<number> {
    const threshold = currentDay - EXPIRATION_TIME_DAYS;
    let dropped = 0;
    for (const record of await this.#resolutionsInState(SIPAState.UNFUNDED)) {
      if (record.day < threshold) {
        await this.#deleteResolution(record.sipa);
        dropped++;
      }
    }
    // Cache rows outside the window go too, uncounted: a dormant row was never a watched SIPA.
    for await (const [key, stored] of this.cachedProofs.entriesAsync()) {
      if (stored.key.day < threshold) {
        await this.cachedProofs.delete(key);
      }
    }
    return dropped;
  }

  // PROOF CACHE

  claimCachedProofSlot(key: CachedProofKey): Promise<boolean> {
    // One transaction for the read and the write, so two concurrent claims for one slot cannot both win.
    return this.store.transactionAsync(async () => {
      const existing = await this.cachedProofs.getAsync(cacheKey(key));
      if (existing && (existing.state === 'ready' || Date.now() - existing.claimedAt < CACHED_PROOF_CLAIM_TIMEOUT_MS)) {
        return false;
      }
      await this.cachedProofs.set(cacheKey(key), { key, state: 'pending', claimedAt: Date.now() });
      return true;
    });
  }

  fillCachedProof(
    key: CachedProofKey,
    nonce: number,
    record: Omit<ResolutionRecord, 'sipaState'>,
    response: Hex,
  ): Promise<boolean> {
    return this.store.transactionAsync(async () => {
      const existing = await this.cachedProofs.getAsync(cacheKey(key));
      if (existing?.state !== 'pending') {
        return false;
      }
      await this.cachedProofs.set(cacheKey(key), {
        ...existing,
        state: 'ready',
        nonce,
        record: resolutionToJson(record),
        response,
      });
      return true;
    });
  }

  popCachedProof(userAddress: Hex, day: number, contextHash: Hex): Promise<Hex | undefined> {
    // Delete and insert in one transaction: a served row is a watched resolution or it is not served at all.
    return this.store.transactionAsync(async () => {
      for await (const [key, stored] of this.cachedProofs.entriesAsync()) {
        if (
          stored.state !== 'ready' ||
          stored.key.userAddress !== userAddress ||
          stored.key.day !== day ||
          stored.key.contextHash !== contextHash
        ) {
          continue;
        }
        await this.cachedProofs.delete(key);
        await this.#writeResolution({ ...resolutionFromJson(stored.record!), sipaState: SIPAState.UNFUNDED });
        return stored.response;
      }
      return undefined;
    });
  }

  async getCachedProof(key: CachedProofKey): Promise<CachedProof | undefined> {
    const stored = await this.cachedProofs.getAsync(cacheKey(key));
    return stored ? cachedProofFromStored(stored) : undefined;
  }

  async upsertKnownUsers(users: KnownUser[]): Promise<void> {
    for (const user of users) {
      // First-seen wins: the block is scan provenance, not a value later scans should move.
      if ((await this.knownUsers.getAsync(user.userAddress)) === undefined) {
        await this.knownUsers.set(user.userAddress, user.seenBlock.toString());
      }
    }
  }

  async pageKnownUsers(after: Hex | undefined, limit: number): Promise<Hex[]> {
    const page: Hex[] = [];
    for await (const key of this.knownUsers.keysAsync()) {
      if (after !== undefined && key <= after) {
        continue;
      }
      page.push(key as Hex);
      if (page.length === limit) {
        break;
      }
    }
    return page;
  }

  async countUsersWithoutCachedProof(day: number): Promise<number> {
    const ready = new Set<string>();
    for await (const stored of this.cachedProofs.valuesAsync()) {
      if (stored.state === 'ready' && stored.key.day === day) {
        ready.add(stored.key.userAddress);
      }
    }
    let missing = 0;
    for await (const key of this.knownUsers.keysAsync()) {
      if (!ready.has(key)) {
        missing++;
      }
    }
    return missing;
  }

  async setRegistryCursor(block: bigint, hash: Hex): Promise<void> {
    await this.registryCursor.set({ block: block.toString(), hash });
  }

  async getRegistryCursor(): Promise<{ block: bigint; hash: Hex } | undefined> {
    const cursor = await this.registryCursor.getAsync();
    return cursor ? { block: BigInt(cursor.block), hash: cursor.hash } : undefined;
  }

  async setSweepCursor(day: number, afterUser: Hex | undefined): Promise<void> {
    await this.sweepCursor.set({ day, ...(afterUser === undefined ? {} : { afterUser }) });
  }

  async getSweepCursor(): Promise<{ day: number; afterUser?: Hex } | undefined> {
    return (await this.sweepCursor.getAsync()) ?? undefined;
  }
}
