import type { StateManagerInterface } from '@ethereumjs/common';
import { Account, type Address, bytesToHex, createAccountFromRLP, hexToBytes } from '@ethereumjs/util';
import { keccak_256 } from '@noble/hashes/sha3';

const keccak256 = (bytes: Uint8Array) => keccak_256(bytes);

/**
 * Where state comes from below the first local block: nothing for a fresh
 * chain, a public RPC pinned at the fork block for a mainnet fork. Reads only;
 * every write lands in the journal above it.
 */
export interface StateSource {
  getAccount(address: string): Promise<Account | undefined>;
  getCode(address: string): Promise<Uint8Array>;
  getStorage(address: string, slot: string): Promise<Uint8Array>;
}

export const emptySource: StateSource = {
  getAccount: async () => undefined,
  getCode: async () => new Uint8Array(0),
  getStorage: async () => new Uint8Array(0),
};

/**
 * What one block changed: an account as its RLP (null for deleted), code,
 * storage by slot (hex, as the EVM keys it), and the addresses whose storage
 * was cleared before this block's writes to them. The unit of history and of
 * a snapshot.
 */
export interface StateDiff {
  accounts: Map<string, Uint8Array | null>;
  code: Map<string, Uint8Array>;
  storage: Map<string, Map<string, Uint8Array>>;
  cleared: Set<string>;
}

function emptyDiff(): StateDiff {
  return { accounts: new Map(), code: new Map(), storage: new Map(), cleared: new Set() };
}

export function isEmptyDiff(diff: StateDiff): boolean {
  return diff.accounts.size === 0 && diff.code.size === 0 && diff.storage.size === 0 && diff.cleared.size === 0;
}

/** Folds `child` into `parent`: a clear in the child drops the parent's writes to that address first. */
function mergeInto(parent: StateDiff, child: StateDiff): void {
  for (const address of child.cleared) {
    parent.storage.delete(address);
    parent.cleared.add(address);
  }
  for (const [address, account] of child.accounts) parent.accounts.set(address, account);
  for (const [address, code] of child.code) parent.code.set(address, code);
  for (const [address, slots] of child.storage) {
    const into = parent.storage.get(address) ?? new Map<string, Uint8Array>();
    for (const [slot, value] of slots) into.set(slot, value);
    parent.storage.set(address, into);
  }
}

/** A value's versions by block number, ascending; `at(n)` is the latest at or before `n`. */
class Versions<V> {
  readonly blocks: number[] = [];
  readonly values: V[] = [];
  push(block: number, value: V): void {
    this.blocks.push(block);
    this.values.push(value);
  }
  /** Index of the latest version at or before `block`, or -1. */
  indexAt(block: number): number {
    let lo = 0;
    let hi = this.blocks.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.blocks[mid] <= block) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  }
}

/**
 * The chain's state as a source plus one diff per sealed block, indexed by
 * key so a read at any block is a binary search. A fresh chain is the empty
 * source; a fork is a remote one. Its per-block diffs are what a snapshot
 * stores, so a snapshot of a fork is only what the app changed.
 */
export class JournalStore {
  private readonly accounts = new Map<string, Versions<Uint8Array | null>>();
  private readonly code = new Map<string, Versions<Uint8Array>>();
  private readonly storage = new Map<string, Map<string, Versions<Uint8Array>>>();
  private readonly clears = new Map<string, number[]>();
  private readonly roots: Uint8Array[] = [];
  private readonly rootIndex = new Map<string, number>();
  readonly diffs: StateDiff[] = [];

  constructor(readonly source: StateSource = emptySource) {}

  /** The number of the latest sealed block, -1 before genesis. */
  get head(): number {
    return this.diffs.length - 1;
  }

  rootAt(block: number): Uint8Array {
    return this.roots[block];
  }

  blockOfRoot(root: Uint8Array): number | undefined {
    return this.rootIndex.get(bytesToHex(root));
  }

  /** The root `diff` would seal to on top of the head: synthetic, a hash of the parent root and the diff. */
  rootFor(diff: StateDiff): Uint8Array {
    const parent = this.head >= 0 ? this.roots[this.head] : new Uint8Array(32);
    return keccak256(concat([parent, encodeDiffDigest(diff)]));
  }

  /** Records `diff` as block `head + 1`. */
  seal(diff: StateDiff): number {
    const block = this.head + 1;
    const root = this.rootFor(diff);
    for (const address of diff.cleared) {
      const list = this.clears.get(address) ?? [];
      list.push(block);
      this.clears.set(address, list);
    }
    for (const [address, account] of diff.accounts) versionsOf(this.accounts, address).push(block, account);
    for (const [address, code] of diff.code) versionsOf(this.code, address).push(block, code);
    for (const [address, slots] of diff.storage) {
      const bySlot = this.storage.get(address) ?? new Map<string, Versions<Uint8Array>>();
      this.storage.set(address, bySlot);
      for (const [slot, value] of slots) versionsOf(bySlot, slot).push(block, value);
    }
    this.diffs.push(diff);
    this.roots.push(root);
    this.rootIndex.set(bytesToHex(root), block);
    return block;
  }

  async getAccount(address: string, block: number): Promise<Account | undefined> {
    const versions = this.accounts.get(address);
    const at = versions?.indexAt(block) ?? -1;
    if (at >= 0) {
      const rlp = versions!.values[at];
      return rlp === null ? undefined : createAccountFromRLP(rlp);
    }
    return this.source.getAccount(address);
  }

  async getCode(address: string, block: number): Promise<Uint8Array> {
    const versions = this.code.get(address);
    const at = versions?.indexAt(block) ?? -1;
    return at >= 0 ? versions!.values[at] : this.source.getCode(address);
  }

  async getStorage(address: string, slot: string, block: number): Promise<Uint8Array> {
    const versions = this.storage.get(address)?.get(slot);
    const at = versions?.indexAt(block) ?? -1;
    const clearedAt = lastAtOrBefore(this.clears.get(address), block);
    // A write in the block that cleared the address came after the clear (a diff folds clears first).
    if (at >= 0 && versions!.blocks[at] >= clearedAt) return versions!.values[at];
    if (clearedAt >= 0) return new Uint8Array(0);
    return this.source.getStorage(address, slot);
  }
}

function versionsOf<V>(map: Map<string, Versions<V>>, key: string): Versions<V> {
  let versions = map.get(key);
  if (!versions) {
    versions = new Versions<V>();
    map.set(key, versions);
  }
  return versions;
}

function lastAtOrBefore(blocks: number[] | undefined, block: number): number {
  if (!blocks) return -1;
  for (let i = blocks.length - 1; i >= 0; i--) if (blocks[i] <= block) return blocks[i];
  return -1;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** A deterministic digest of a diff (sorted keys), what a synthetic state root hashes. */
function encodeDiffDigest(diff: StateDiff): Uint8Array {
  const json = JSON.stringify(diffToJson(diff));
  return keccak256(new TextEncoder().encode(json));
}

/** A diff as plain JSON with sorted keys: a snapshot's per-block entry. */
export interface StateDiffJson {
  accounts: [string, string | null][];
  code: [string, string][];
  storage: [string, [string, string][]][];
  cleared: string[];
}

export function diffToJson(diff: StateDiff): StateDiffJson {
  const sorted = <V>(map: Map<string, V>) => [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    accounts: sorted(diff.accounts).map(([a, rlp]) => [a, rlp === null ? null : bytesToHex(rlp)]),
    code: sorted(diff.code).map(([a, code]) => [a, bytesToHex(code)]),
    storage: sorted(diff.storage).map(([a, slots]) => [a, sorted(slots).map(([s, v]) => [s, bytesToHex(v)])]),
    cleared: [...diff.cleared].sort(),
  };
}

export function diffFromJson(json: StateDiffJson): StateDiff {
  return {
    accounts: new Map(json.accounts.map(([a, rlp]) => [a, rlp === null ? null : hexToBytes(rlp as `0x${string}`)])),
    code: new Map(json.code.map(([a, code]) => [a, hexToBytes(code as `0x${string}`)])),
    storage: new Map(
      json.storage.map(([a, slots]) => [a, new Map(slots.map(([s, v]) => [s, hexToBytes(v as `0x${string}`)]))]),
    ),
    cleared: new Set(json.cleared),
  };
}

/**
 * The EVM's view of the store at one block: reads fall through its own
 * checkpoint frames to the store at `block`, writes stay in the frames. The
 * tip view's base frame is the pending block (what the next seal records,
 * cheat-code writes included); a view at an older block is a throwaway for a
 * call or a simulation.
 */
export class JournalStateManager implements StateManagerInterface {
  private frames: StateDiff[] = [emptyDiff()];
  readonly originalStorageCache: StateManagerInterface['originalStorageCache'];
  private readonly originals = new Map<string, Uint8Array>();

  constructor(
    readonly store: JournalStore,
    /** The sealed block reads fall through to; `undefined` follows the store's head. */
    private readonly atBlock?: number,
  ) {
    this.originalStorageCache = {
      get: async (address: Address, key: Uint8Array) => {
        const id = `${address.toString()}_${bytesToHex(key)}`;
        const cached = this.originals.get(id);
        if (cached) return cached;
        const value = await this.getStorage(address, key);
        this.originals.set(id, value);
        return value;
      },
      clear: () => this.originals.clear(),
    };
  }

  private get block(): number {
    return this.atBlock ?? this.store.head;
  }

  private get top(): StateDiff {
    return this.frames[this.frames.length - 1];
  }

  /** The pending diff (the base frame), once every checkpoint has closed. */
  pending(): StateDiff {
    if (this.frames.length !== 1) throw new Error(`l1-sim: ${this.frames.length - 1} checkpoint(s) still open`);
    return this.frames[0];
  }

  /** Hands the pending diff over (to be sealed) and starts an empty one. */
  takePending(): StateDiff {
    const diff = this.pending();
    this.frames = [emptyDiff()];
    this.originals.clear();
    return diff;
  }

  async getAccount(address: Address): Promise<Account | undefined> {
    const key = address.toString();
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const frame = this.frames[i];
      if (frame.accounts.has(key)) {
        const rlp = frame.accounts.get(key)!;
        return rlp === null ? undefined : createAccountFromRLP(rlp);
      }
    }
    return this.store.getAccount(key, this.block);
  }

  async putAccount(address: Address, account?: Account): Promise<void> {
    this.top.accounts.set(address.toString(), account === undefined ? null : account.serialize());
  }

  async deleteAccount(address: Address): Promise<void> {
    const key = address.toString();
    this.top.accounts.set(key, null);
    this.top.code.delete(key);
  }

  async modifyAccountFields(address: Address, fields: Parameters<StateManagerInterface['modifyAccountFields']>[1]) {
    const account = (await this.getAccount(address)) ?? new Account();
    account.nonce = fields.nonce ?? account.nonce;
    account.balance = fields.balance ?? account.balance;
    account.storageRoot = fields.storageRoot ?? account.storageRoot;
    account.codeHash = fields.codeHash ?? account.codeHash;
    await this.putAccount(address, account);
  }

  async getCode(address: Address): Promise<Uint8Array> {
    const key = address.toString();
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const code = this.frames[i].code.get(key);
      if (code) return code;
    }
    return this.store.getCode(key, this.block);
  }

  async putCode(address: Address, value: Uint8Array): Promise<void> {
    this.top.code.set(address.toString(), value);
    if ((await this.getAccount(address)) === undefined) await this.putAccount(address, new Account());
    await this.modifyAccountFields(address, { codeHash: keccak256(value) });
  }

  async getCodeSize(address: Address): Promise<number> {
    return (await this.getCode(address)).length;
  }

  async getStorage(address: Address, key: Uint8Array): Promise<Uint8Array> {
    const account = address.toString();
    const slot = bytesToHex(key);
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const frame = this.frames[i];
      const value = frame.storage.get(account)?.get(slot);
      if (value) return value;
      if (frame.cleared.has(account)) return new Uint8Array(0);
    }
    return this.store.getStorage(account, slot, this.block);
  }

  async putStorage(address: Address, key: Uint8Array, value: Uint8Array): Promise<void> {
    const account = address.toString();
    const slots = this.top.storage.get(account) ?? new Map<string, Uint8Array>();
    slots.set(bytesToHex(key), value);
    this.top.storage.set(account, slots);
  }

  async clearStorage(address: Address): Promise<void> {
    const account = address.toString();
    this.top.storage.delete(account);
    this.top.cleared.add(account);
  }

  async checkpoint(): Promise<void> {
    this.frames.push(emptyDiff());
  }

  async commit(): Promise<void> {
    const child = this.frames.pop()!;
    mergeInto(this.top, child);
  }

  async revert(): Promise<void> {
    this.frames.pop();
  }

  async flush(): Promise<void> {}

  clearCaches(): void {}

  /** The root the pending diff would seal to; the sealed root when nothing is pending. */
  async getStateRoot(): Promise<Uint8Array> {
    if (this.atBlock === undefined) {
      const pending = this.frames[0];
      if (this.frames.length === 1 && isEmptyDiff(pending) && this.store.head >= 0)
        return this.store.rootAt(this.store.head);
      const merged = emptyDiff();
      for (const frame of this.frames) mergeInto(merged, frame);
      return this.store.rootFor(merged);
    }
    return this.store.rootAt(this.atBlock);
  }

  async setStateRoot(root: Uint8Array): Promise<void> {
    const block = this.store.blockOfRoot(root);
    if (block === undefined || block !== this.block)
      throw new Error(`l1-sim: cannot move a view to root ${bytesToHex(root)}`);
  }

  async hasStateRoot(root: Uint8Array): Promise<boolean> {
    return this.store.blockOfRoot(root) !== undefined;
  }

  /** An isolated copy at the same block, its frames copied so writes never leak back. */
  shallowCopy(): JournalStateManager {
    const copy = new JournalStateManager(this.store, this.block);
    const merged = emptyDiff();
    for (const frame of this.frames) mergeInto(merged, frame);
    copy.frames = [merged];
    return copy;
  }

  /** A throwaway view at sealed block `block`, plus this view's pending writes when `block` is the head. */
  viewAt(block: number, includePending: boolean): JournalStateManager {
    const view = new JournalStateManager(this.store, block);
    if (includePending) {
      const merged = emptyDiff();
      for (const frame of this.frames) mergeInto(merged, frame);
      view.frames = [merged];
    }
    return view;
  }
}
