import type { AztecAsyncMap, AztecAsyncSingleton } from '@aztec/kv-store';
import { type AztecLMDBStoreV2, openStoreAt, openTmpStore } from '@aztec/kv-store/lmdb-v2';
import { TxHash } from '@aztec/stdlib/tx';

import { MAX_NONCE } from '@oxide/oxide-lib/oxide_constants.gen.js';

import type { Address, Hex } from 'viem';

/** Lifecycle of a SIPA: created → deposit observed → broadcast on L2. */
export enum SIPAState {
  /** No deposit token balance observed at the SIPA yet. */
  UNFUNDED = 'unfunded',
  /** A deposit token balance was observed at the SIPA. */
  FUNDED = 'funded',
  /** `broadcast_sipa` landed on L2. */
  BROADCASTED = 'broadcasted',
  // Finalized is not a "real" state as when a SIPA's broadcast L2 tx is finalized we just drop the record.
  // FINALIZED = 'finalized',
}

/** Everything the watcher and broadcaster need to act on a single resolution, keyed by its SIPA. */
export type ResolutionRecord = {
  recipientCommitment: Hex;
  sharedSecret: Hex;
  recoveryAddress: Address;
  recipientL2Address: Hex;
  rollupVersion: bigint;
  depositPool: Address;
  depositFeeStore: Address;
  sipa: Address;
  day: number;
  nonce: number;
  sipaState: SIPAState;
  /** Hex string representation of the `broadcast_sipa` L2 tx hash */
  broadcastTxHash?: string;
};

/** Days to keep behind the current day before pruning stale nonce counters and never-funded resolutions. */
const EXPIRATION_TIME_DAYS = 1;

// TODO(GK-740): Replace this LMDB-backed store (or front it with an interface) with a SQL DB (or some other scalable
// db) for production so state is shared across instances. See https://linear.app/aztec-labs/issue/GK-740
export class ResolverStore {
  private constructor(
    private readonly store: AztecLMDBStoreV2,
    private readonly nonces: AztecAsyncMap<string, number>,
    private readonly resolutions: AztecAsyncMap<string, ResolutionRecord>,
    private readonly lastScannedBlock: AztecAsyncSingleton<{ block: number; hash: Hex }>,
    private readonly depositTokens: AztecAsyncSingleton<string[]>,
  ) {}

  static #wrap(store: AztecLMDBStoreV2): ResolverStore {
    return new ResolverStore(
      store,
      store.openMap('nonces'),
      store.openMap('resolutions'),
      store.openSingleton('last_scanned_block'),
      store.openSingleton('deposit_tokens'),
    );
  }

  static async open(dataDir: string): Promise<ResolverStore> {
    return ResolverStore.#wrap(await openStoreAt(dataDir));
  }

  /** Ephemeral store for tests. */
  static async openEphemeral(): Promise<ResolverStore> {
    return ResolverStore.#wrap(await openTmpStore('resolver-service', true));
  }

  /** Allocates the next nonce for `(userIdentifier, day)`, starting at 0. */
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

  /**
   * Entry point of the resolution lifecycle: inserts a record as UNFUNDED. State then advances only via the flips or
   * the revert.
   */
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

  /** Moves the given SIPA to BROADCASTED, recording the L2 broadcast tx hash. */
  async flipToBroadcasted(sipa: Address, broadcastTxHash: TxHash): Promise<void> {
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

  /** Reverts a BROADCASTED resolution whose broadcast L2 tx dropped back to FUNDED. */
  async revertToFunded(sipa: Address): Promise<void> {
    const record = await this.getResolution(sipa);
    // Only BROADCASTED SIPAs are reverted and they are never deleted, so anything else here is a bug.
    if (record?.sipaState !== SIPAState.BROADCASTED) {
      throw new Error(`revertToFunded: SIPA ${sipa} is not in BROADCASTED state (got ${record?.sipaState})`);
    }
    const { broadcastTxHash: _drop, ...rest } = record;
    await this.#writeResolution({ ...rest, sipaState: SIPAState.FUNDED });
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

  getBroadcastedResolutions(): Promise<ResolutionRecord[]> {
    return this.#resolutionsInState(SIPAState.BROADCASTED);
  }

  async setLastScannedBlock(block: bigint, hash: Hex): Promise<void> {
    await this.lastScannedBlock.set({ block: Number(block), hash });
  }

  /** The scan cursor, or undefined before the first completed poll. */
  async getLastScannedBlock(): Promise<{ block: bigint; hash: Hex } | undefined> {
    const cursor = await this.lastScannedBlock.getAsync();
    return cursor ? { block: BigInt(cursor.block), hash: cursor.hash } : undefined;
  }

  /**
   * Pins the deposit token set on first use and rejects any later change: blocks below the scan cursor were only ever
   * scanned for the initial deposit tokens and we do not yet handle re-scanning so throwing here is a safe initial
   * solution. If we didn't do this deposits of the newly added tokens could be missed.
   */
  async assertDepositTokensUnchanged(tokens: Address[]): Promise<void> {
    const configured = tokens.map(t => t.toLowerCase()).sort();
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

  /** Drops a BROADCASTED SIPA whose broadcast L2 tx finalized. */
  async pruneFinalized(sipa: Address): Promise<void> {
    const record = await this.getResolution(sipa);
    // Only BROADCASTED SIPAs finalize and they are never deleted otherwise, so anything else here is a bug.
    if (record?.sipaState !== SIPAState.BROADCASTED) {
      throw new Error(`pruneFinalized: SIPA ${sipa} is not in BROADCASTED state (got ${record?.sipaState})`);
    }
    await this.#deleteResolution(sipa);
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
