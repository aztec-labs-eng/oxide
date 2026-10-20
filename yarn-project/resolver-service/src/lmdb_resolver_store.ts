import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { AztecAsyncMap, AztecAsyncSingleton } from '@aztec-labs/kv-store';
import { type AztecLMDBStoreV2, openStoreAt, openTmpStore } from '@aztec-labs/kv-store/lmdb-v2';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import type { Hex } from 'viem';

import {
  EXPIRATION_TIME_DAYS,
  type FundedBacklog,
  MAX_BROADCAST_ERROR_LENGTH,
  type ResolutionRecord,
  type ResolverStore,
  SIPAState,
  grownDepositTokens,
} from './resolver_store.js';

/** A record written before the forwarding table has `portal` and no `forwardingTable`. `fundedAt` is in epoch ms. */
type StoredResolutionRecord = Omit<ResolutionRecord, 'sipa' | 'forwardingTable' | 'fundedAt'> & {
  sipa: string;
  forwardingTable?: string;
  portal?: string;
  fundedAt?: number;
};

function resolutionFromStored(stored: StoredResolutionRecord): ResolutionRecord {
  const { portal: _portal, forwardingTable, fundedAt, ...rest } = stored;
  return {
    ...rest,
    sipa: EthAddress.fromString(stored.sipa),
    ...(forwardingTable === undefined ? {} : { forwardingTable: EthAddress.fromString(forwardingTable) }),
    ...(fundedAt === undefined ? {} : { fundedAt: new Date(fundedAt) }),
  };
}

function resolutionToStored(record: ResolutionRecord): StoredResolutionRecord {
  const { forwardingTable, fundedAt, ...rest } = record;
  return {
    ...rest,
    sipa: record.sipa.toString(),
    ...(forwardingTable === undefined ? {} : { forwardingTable: forwardingTable.toString() }),
    ...(fundedAt === undefined ? {} : { fundedAt: fundedAt.getTime() }),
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

  static async #wrap(store: AztecLMDBStoreV2): Promise<LmdbResolverStore> {
    const wrapped = new LmdbResolverStore(
      store,
      store.openMap('nonces'),
      store.openMap('resolutions'),
      store.openSingleton('last_scanned_block'),
      store.openSingleton('watcher_heartbeat'),
      store.openSingleton('deposit_tokens'),
    );
    await wrapped.#migrate();
    return wrapped;
  }

  /** Records funded before `fundedAt` existed get the migration time, so the funded age gauges still see them. */
  async #migrate(): Promise<void> {
    const now = Date.now();
    for await (const stored of this.resolutions.valuesAsync()) {
      if (stored.fundedAt === undefined && stored.sipaState !== SIPAState.UNFUNDED) {
        await this.resolutions.set(stored.sipa, { ...stored, fundedAt: now });
      }
    }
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

  async flipToFunded(sipas: EthAddress[], fundedAt: Date): Promise<void> {
    for (const sipa of sipas) {
      const record = await this.getResolution(sipa);
      if (record?.sipaState === SIPAState.UNFUNDED) {
        await this.#writeResolution({ ...record, sipaState: SIPAState.FUNDED, fundedAt });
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

  async recordBroadcastFailure(sipa: EthAddress, error: string): Promise<void> {
    const record = await this.getResolution(sipa);
    if (record) {
      await this.#writeResolution({
        ...record,
        broadcastAttempts: (record.broadcastAttempts ?? 0) + 1,
        lastBroadcastError: error.slice(0, MAX_BROADCAST_ERROR_LENGTH),
      });
    }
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

  async getFundedBacklog(stuckBefore: Date): Promise<FundedBacklog> {
    let oldestFundedAt: Date | undefined;
    let stuck = 0;
    for (const { fundedAt } of await this.#resolutionsInState(SIPAState.FUNDED)) {
      if (fundedAt === undefined) {
        continue;
      }
      if (oldestFundedAt === undefined || fundedAt < oldestFundedAt) {
        oldestFundedAt = fundedAt;
      }
      if (fundedAt < stuckBefore) {
        stuck++;
      }
    }
    return { ...(oldestFundedAt === undefined ? {} : { oldestFundedAt }), stuck };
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

  async pinDepositTokens(tokens: EthAddress[]): Promise<EthAddress[]> {
    const configured = tokens.map(t => t.toString()).sort();
    const pinned = await this.depositTokens.getAsync();
    const added = grownDepositTokens(pinned, configured);
    if (added.length > 0 || !pinned) {
      await this.depositTokens.set(configured);
    }
    return pinned ? added.map(EthAddress.fromString) : [];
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
