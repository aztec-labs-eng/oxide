import type { AztecAsyncMap, AztecAsyncSingleton } from '@aztec/kv-store';
import { type AztecLMDBStoreV2, openStoreAt, openTmpStore } from '@aztec/kv-store/lmdb-v2';

import { MAX_NONCE } from '@oxide/resolver-lib/resolution.js';

import type { Address, Hex } from 'viem';

/** Everything the watcher and publisher need to act on a single resolution, keyed by its SIPA. */
export type ResolutionRecord = {
  recipientHash: Hex;
  sharedSecret: Hex;
  recoveryAddress: Address;
  recipientL2Address: Hex;
  rollupVersion: number;
  depositPool: Address;
  subsidyManager: Address;
  sipaAddress: Address;
  day: number;
  nonce: number;
  /** A deposit token balance was observed at the SIPA. */
  funded: boolean;
  /** `publish_resolution` landed on L2. */
  published: boolean;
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

// TODO(benesjan): Handle pruning of old nonces
export class ResolverStore {
  private readonly nonceMutex = new KeyedMutex();

  private constructor(
    private readonly store: AztecLMDBStoreV2,
    readonly nonces: AztecAsyncMap<string, number>,
    readonly resolutions: AztecAsyncMap<string, ResolutionRecord>,
    readonly watchCursor: AztecAsyncSingleton<number>,
  ) {}

  private static wrap(store: AztecLMDBStoreV2): ResolverStore {
    return new ResolverStore(
      store,
      store.openMap('nonces'),
      store.openMap('resolutions'),
      store.openSingleton('watch_cursor'),
    );
  }

  static async open(dataDir: string): Promise<ResolverStore> {
    return ResolverStore.wrap(await openStoreAt(dataDir));
  }

  /** Ephemeral store for tests. */
  static async openEphemeral(): Promise<ResolverStore> {
    return ResolverStore.wrap(await openTmpStore('resolver-service', true));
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

  async putResolution(record: ResolutionRecord): Promise<void> {
    await this.resolutions.set(record.sipaAddress.toLowerCase(), record);
  }

  getResolution(sipaAddress: Address): Promise<ResolutionRecord | undefined> {
    return this.resolutions.getAsync(sipaAddress.toLowerCase());
  }

  async allResolutions(): Promise<ResolutionRecord[]> {
    const out: ResolutionRecord[] = [];
    for await (const record of this.resolutions.valuesAsync()) {
      out.push(record);
    }
    return out;
  }

  async getWatchCursor(): Promise<bigint | undefined> {
    const value = await this.watchCursor.getAsync();
    return value === undefined ? undefined : BigInt(value);
  }

  async setWatchCursor(block: bigint): Promise<void> {
    await this.watchCursor.set(Number(block));
  }

  async close(): Promise<void> {
    await this.store.close();
  }
}
