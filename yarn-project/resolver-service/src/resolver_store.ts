import type { AztecAsyncMap, AztecAsyncSingleton } from '@aztec/kv-store';
import { type AztecLMDBStoreV2, openStoreAt, openTmpStore } from '@aztec/kv-store/lmdb-v2';
import { TxHash } from '@aztec/stdlib/tx';

import { MAX_NONCE } from '@oxide/resolver-lib/resolution.js';

import type { Address, Hex } from 'viem';

/** Lifecycle of a resolution: created → deposit observed → published on L2. */
export enum SIPAState {
  /** No deposit token balance observed at the SIPA yet. */
  UNFUNDED = 'unfunded',
  /** A deposit token balance was observed at the SIPA. */
  FUNDED = 'funded',
  /** `publish_resolution` landed on L2. */
  PUBLISHED = 'published',
  // Finalized is not a "real" state as when SIPAs publish L2 tx is finalized we just drop the record.
  // FINALIZED = 'finalized',
}

/** Everything the watcher and publisher need to act on a single resolution, keyed by its SIPA. */
export type ResolutionRecord = {
  recipientHash: Hex;
  sharedSecret: Hex;
  recoveryAddress: Address;
  recipientL2Address: Hex;
  rollupVersion: bigint;
  depositPool: Address;
  sipa: Address;
  day: number;
  nonce: number;
  sipaState: SIPAState;
  /** Hex string representation of the `publish_resolution` L2 tx hash */
  publishTxHash?: string;
};

/** Serializes read-modify-write per key so concurrent requests can't reuse a nonce. */
class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(task, task);
    this.tails.set(
      key,
      next.catch(() => undefined),
    );
    return next;
  }
}

/** Days to keep behind the current day before pruning stale nonce counters and never-funded resolutions. */
const EXPIRATION_TIME_DAYS = 1;

export class ResolverStore {
  private readonly nonceMutex = new KeyedMutex();

  private constructor(
    private readonly store: AztecLMDBStoreV2,
    readonly nonces: AztecAsyncMap<string, number>,
    readonly resolutions: AztecAsyncMap<string, ResolutionRecord>,
    readonly lastScannedBlock: AztecAsyncSingleton<{ block: number; hash: Hex }>,
  ) {}

  static #wrap(store: AztecLMDBStoreV2): ResolverStore {
    return new ResolverStore(
      store,
      store.openMap('nonces'),
      store.openMap('resolutions'),
      store.openSingleton('last_scanned_block'),
    );
  }

  static async open(dataDir: string): Promise<ResolverStore> {
    return ResolverStore.#wrap(await openStoreAt(dataDir));
  }

  /** Ephemeral store for tests. */
  static async openEphemeral(): Promise<ResolverStore> {
    return ResolverStore.#wrap(await openTmpStore('resolver-service', true));
  }

  /** Atomically allocates the next nonce for `(userIdentifier, day)`, starting at 0. */
  nextNonce(userIdentifier: Hex, day: number): Promise<number> {
    const key = `${userIdentifier}:${day}`;
    return this.nonceMutex.run(key, async () => {
      const current = (await this.nonces.getAsync(key)) ?? 0;
      if (current >= MAX_NONCE) {
        throw new Error(`nonce space exhausted for ${key}`);
      }
      await this.nonces.set(key, current + 1);
      return current;
    });
  }

  /** Entry point of the resolution lifecycle: inserts a record as UNFUNDED. State then advances only via the flips. */
  async putResolution(record: Omit<ResolutionRecord, 'sipaState'>): Promise<void> {
    await this.#writeResolution({ ...record, sipaState: SIPAState.UNFUNDED });
  }

  async #writeResolution(record: ResolutionRecord): Promise<void> {
    const sipa = record.sipa.toLowerCase() as Address;
    await this.resolutions.set(sipa, { ...record, sipa });
  }

  /** Moves the given SIPAs to FUNDED. Skips any that are unknown or already past UNFUNDED. */
  async flipToFunded(sipas: Address[]): Promise<void> {
    for (const sipa of sipas) {
      const record = await this.getResolution(sipa);
      if (record?.sipaState === SIPAState.UNFUNDED) {
        await this.#writeResolution({ ...record, sipaState: SIPAState.FUNDED });
      }
    }
  }

  /** Moves the given SIPA to PUBLISHED, recording the L2 publish tx hash. */
  async flipToPublished(sipa: Address, publishTxHash: TxHash): Promise<void> {
    const record = await this.getResolution(sipa);
    if (!record) {
      // Pruner prunes only funded SIPAs so this cannot occurr under normal circumstances and hence it's a bug.
      throw new Error(`flipToPublished: no resolution for sipa ${sipa}`);
    }
    await this.#writeResolution({
      ...record,
      sipaState: SIPAState.PUBLISHED,
      publishTxHash: publishTxHash.toString(),
    });
  }

  getResolution(sipa: Address): Promise<ResolutionRecord | undefined> {
    return this.resolutions.getAsync(sipa.toLowerCase());
  }

  async #deleteResolution(sipa: Address): Promise<void> {
    await this.resolutions.delete(sipa.toLowerCase());
  }

  async #resolutionsInState(state: SIPAState): Promise<ResolutionRecord[]> {
    const out: ResolutionRecord[] = [];
    for await (const record of this.resolutions.valuesAsync()) {
      if (record.sipaState === state) {
        out.push(record);
      }
    }
    return out;
  }

  async getUnfundedSIPAs(): Promise<Address[]> {
    return (await this.#resolutionsInState(SIPAState.UNFUNDED)).map(r => r.sipa);
  }

  getFundedResolutions(): Promise<ResolutionRecord[]> {
    return this.#resolutionsInState(SIPAState.FUNDED);
  }

  getPublishedResolutions(): Promise<ResolutionRecord[]> {
    return this.#resolutionsInState(SIPAState.PUBLISHED);
  }

  async setLastScannedBlock(block: bigint, hash: Hex): Promise<void> {
    await this.lastScannedBlock.set({ block: Number(block), hash });
  }

  async getLastScannedBlock(): Promise<{ block: bigint; hash: Hex | undefined }> {
    const cursor = await this.lastScannedBlock.getAsync();
    return { block: BigInt(cursor?.block ?? 0), hash: cursor?.hash };
  }

  async close(): Promise<void> {
    await this.store.close();
  }

  // PRUNE RELATED FUNCTIONALITY FOLLOWS

  /** Publish tx hashes of published resolutions; the caller checks finality and feeds back the finalized ones via
   *  {@link prune}. */
  async getPublishTxs(): Promise<TxHash[]> {
    return (await this.getPublishedResolutions())
      .map(r => r.publishTxHash)
      .filter((h): h is string => h !== undefined)
      .map(h => TxHash.fromString(h));
  }

  /** Drops nonce counters from days outside the retention window. Returns the number dropped. */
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

  /** Drops published resolutions whose L2 tx is finalized. */
  async pruneFinalized(finalizedTxs: TxHash[]): Promise<number> {
    const finalized = new Set(finalizedTxs.map(tx => tx.toString().toLowerCase()));
    let dropped = 0;
    for (const record of await this.getPublishedResolutions()) {
      if (record.publishTxHash !== undefined && finalized.has(record.publishTxHash.toLowerCase())) {
        await this.#deleteResolution(record.sipa);
        dropped++;
      }
    }
    return dropped;
  }

  /** Drops resolutions that never got funded. Returns the number dropped. */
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
