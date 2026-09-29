import { EthAddress } from '@aztec/foundation/eth-address';
import type { AztecAsyncMap, AztecAsyncSingleton } from '@aztec/kv-store';
import { type AztecLMDBStoreV2, openStoreAt, openTmpStore } from '@aztec/kv-store/lmdb-v2';
import { TxHash } from '@aztec/stdlib/tx';

import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';
import type { BlockRef } from '@oxide/watcher-lib/cursor';

import type { Hex } from 'viem';

import {
  EXPIRATION_TIME_DAYS,
  type ResolutionRecord,
  type ResolverStore,
  SIPAState,
  addsDepositTokens,
  depositTokenKeys,
} from './resolver_store.js';

type StoredResolutionRecord = Omit<ResolutionRecord, 'sipa' | 'portal'> & {
  sipa: string;
  portal: string;
};

function resolutionFromStored(stored: StoredResolutionRecord): ResolutionRecord {
  return {
    ...stored,
    sipa: EthAddress.fromString(stored.sipa),
    portal: EthAddress.fromString(stored.portal),
  };
}

function resolutionToStored(record: ResolutionRecord): StoredResolutionRecord {
  return {
    ...record,
    sipa: record.sipa.toString(),
    portal: record.portal.toString(),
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
  ) {}

  static #wrap(store: AztecLMDBStoreV2): LmdbResolverStore {
    return new LmdbResolverStore(
      store,
      store.openMap('nonces'),
      store.openMap('resolutions'),
      store.openSingleton('last_scanned_block'),
      store.openSingleton('watcher_heartbeat'),
      store.openSingleton('deposit_tokens'),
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

  async pinDepositTokens(
    tokens: EthAddress[],
    rescanFrom: (oldestUnfundedDay: number) => Promise<BlockRef>,
  ): Promise<void> {
    const configured = depositTokenKeys(tokens);
    const pinned = await this.depositTokens.getAsync();
    if (pinned === undefined) {
      await this.depositTokens.set(configured);
      return;
    }
    if (!addsDepositTokens(pinned, configured)) {
      return;
    }
    const unfunded = await this.#resolutionsInState(SIPAState.UNFUNDED);
    // Found before the write transaction, because an LMDB transaction cannot wait for L1 reads.
    const start =
      unfunded.length > 0 ? await rescanFrom(unfunded.reduce((day, r) => Math.min(day, r.day), Infinity)) : undefined;
    await this.store.transactionAsync(async () => {
      const cursor = await this.lastScannedBlock.getAsync();
      if (start && cursor && start.block < BigInt(cursor.block)) {
        await this.lastScannedBlock.set({ block: Number(start.block), hash: start.hash });
      }
      await this.depositTokens.set(configured);
    });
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
    return dropped;
  }
}
