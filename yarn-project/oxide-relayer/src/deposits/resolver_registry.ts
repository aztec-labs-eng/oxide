import { EthAddress } from '@aztec/aztec.js/addresses';

import { RegistryAbi } from '@oxide/l1-contracts';

import type { Address, PublicClient } from 'viem';

import type { ResolverScope } from '../cli/config.js';
import { LogCursorSources, type StateStore } from '../state/types.js';

const DEFAULT_LOG_WINDOW = 10_000n;

export interface ResolverRegistryReaderDeps {
  publicClient: PublicClient;
  registry: EthAddress;
  scope: ResolverScope;
  /** Resolver addresses to serve when `scope === 'allowlist'`. */
  allowlist: EthAddress[];
  store: StateStore;
  networkName: string;
  /** Block the registry was deployed at; full `ResolverSignup` scans start here. */
  startBlock?: bigint;
  logWindow?: bigint;
}

/** The `(depositPool, subsidyManager)` tuples currently served, and which resolver each came from. */
export class ResolverTupleSet {
  constructor(private readonly byTuple: Map<string, Set<string>>) {}

  /**
   * Whether the tuple is served, plus the resolver when exactly one maps to it. Multiple resolvers
   * sharing a tuple leave `resolver` undefined so the watcher records no single source.
   */
  match(depositPool: EthAddress, subsidyManager: EthAddress): { inScope: boolean; resolver?: string } {
    const resolvers = this.byTuple.get(tupleKey(depositPool.toString(), subsidyManager.toString()));
    if (!resolvers || resolvers.size === 0) {
      return { inScope: false };
    }
    return { inScope: true, resolver: resolvers.size === 1 ? [...resolvers][0] : undefined };
  }
}

/**
 * Builds the set of in-scope `(depositPool, subsidyManager)` tuples from the SIPA registry.
 *
 * `allowlist` scope reads only the configured resolvers. `all` scope discovers resolver addresses from
 * `ResolverSignup` events (the registry has no enumerator), then reads each resolver's current tuple.
 * The discovered-address set is rebuilt by a full scan once per process, then extended incrementally via
 * a persisted `l1Registry` cursor.
 */
export class ResolverRegistryReader {
  private readonly discovered = new Set<string>();
  private seeded = false;

  constructor(private readonly deps: ResolverRegistryReaderDeps) {}

  async inScopeTuples(): Promise<ResolverTupleSet> {
    const resolvers =
      this.deps.scope === 'allowlist'
        ? this.deps.allowlist.map(a => a.toString().toLowerCase())
        : await this.discover();

    const byTuple = new Map<string, Set<string>>();
    for (const resolver of resolvers) {
      const entry = await this.readResolver(resolver as Address);
      if (!entry) {
        continue;
      }
      const key = tupleKey(entry.depositPool, entry.subsidyManager);
      const set = byTuple.get(key) ?? new Set<string>();
      set.add(resolver);
      byTuple.set(key, set);
    }
    return new ResolverTupleSet(byTuple);
  }

  /** Scan `ResolverSignup` into the in-memory set, advancing the persisted cursor. */
  private async discover(): Promise<string[]> {
    const head = await this.deps.publicClient.getBlockNumber();
    const start = this.deps.startBlock ?? 0n;
    const from = await this.scanFrom(start, head);

    const window = this.deps.logWindow ?? DEFAULT_LOG_WINDOW;
    for (let lo = from; lo <= head; lo += window) {
      const hi = lo + window - 1n > head ? head : lo + window - 1n;
      const logs = await this.deps.publicClient.getContractEvents({
        address: this.deps.registry.toString(),
        abi: RegistryAbi,
        eventName: 'ResolverSignup',
        fromBlock: lo,
        toBlock: hi,
      });
      for (const log of logs) {
        this.discovered.add(log.args.resolver!.toLowerCase());
      }
    }

    this.seeded = true;
    await this.deps.store.upsertL1Cursor({
      source: LogCursorSources.l1Registry,
      networkName: this.deps.networkName,
      address: this.deps.registry,
      blockNumber: head,
      lastPolledAt: new Date(),
    });
    return [...this.discovered];
  }

  /** First scan of a process rebuilds the full set from `start`; later scans resume past the cursor. */
  private async scanFrom(start: bigint, head: bigint): Promise<bigint> {
    if (!this.seeded) {
      return start;
    }
    const cursor = await this.deps.store.getL1Cursor({
      source: LogCursorSources.l1Registry,
      networkName: this.deps.networkName,
      address: this.deps.registry,
    });
    const next = (cursor?.blockNumber ?? start) + 1n;
    return next > head ? head + 1n : next;
  }

  private async readResolver(resolver: Address): Promise<{ depositPool: string; subsidyManager: string } | undefined> {
    const entry = await this.deps.publicClient.readContract({
      address: this.deps.registry.toString(),
      abi: RegistryAbi,
      functionName: 'getResolver',
      args: [resolver],
    });
    // An unregistered address returns a zero-initialized struct (empty url).
    if (entry.url.length === 0) {
      return undefined;
    }
    return { depositPool: entry.depositPool.toLowerCase(), subsidyManager: entry.subsidyManager.toLowerCase() };
  }
}

function tupleKey(depositPool: string, subsidyManager: string): string {
  return `${depositPool.toLowerCase()}:${subsidyManager.toLowerCase()}`;
}
