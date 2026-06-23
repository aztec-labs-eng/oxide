import { EthAddress } from '@aztec/aztec.js/addresses';

import { RegistryAbi } from '@oxide/l1-contracts';

import type { PublicClient, Address as ViemAddress } from 'viem';

import { LogCursorSources, type StateStore } from '../state/types.js';
import { DEFAULT_L1_LOG_WINDOW } from './clients.js';

interface ResolverRegistryReaderBaseDeps {
  publicClient: PublicClient;
  registry: EthAddress;
}

interface ResolverRegistryAllowlistDeps extends ResolverRegistryReaderBaseDeps {
  scope: 'allowlist';
  /** Resolver addresses to serve when `scope === 'allowlist'`. */
  allowlist: EthAddress[];
}

interface ResolverRegistryAllDeps extends ResolverRegistryReaderBaseDeps {
  scope: 'all';
  store: StateStore;
  networkName: string;
  /** Block the registry was deployed at; full `ResolverSignup` scans start here. */
  startBlock?: bigint;
  logWindow?: bigint;
}

export type ResolverRegistryReaderDeps = ResolverRegistryAllowlistDeps | ResolverRegistryAllDeps;

/** The deposit pool / fee-store pairs currently served, and which resolver each came from. */
export class ResolverPoolSet {
  constructor(private readonly byPair: Map<string, Set<string>>) {}

  /**
   * Whether the pair is served, plus the resolver when exactly one maps to it. Multiple resolvers sharing a pair leave
   * `resolver` undefined so the watcher records no single source.
   */
  match(depositPool: EthAddress, depositFeeStore: EthAddress): { inScope: boolean; resolver?: string } {
    const resolvers = this.byPair.get(resolverPairKey(depositPool, depositFeeStore));
    if (!resolvers || resolvers.size === 0) {
      return { inScope: false };
    }
    return { inScope: true, resolver: resolvers.size === 1 ? [...resolvers][0] : undefined };
  }
}

/**
 * Builds the set of in-scope deposit pool / fee-store pairs from the SIPA registry.
 *
 * `allowlist` scope reads only the configured resolvers. `all` scope discovers resolver addresses from
 * `ResolverSignup` events, then reads each resolver's current deposit pool.
 * The discovered-address set is rebuilt by a full scan once per process, then extended incrementally via
 * a persisted `l1Registry` cursor.
 */
export class ResolverRegistryReader {
  private readonly discovered = new Set<string>();
  private seeded = false;

  constructor(private readonly deps: ResolverRegistryReaderDeps) {}

  async inScopePools(): Promise<ResolverPoolSet> {
    const deps = this.deps;
    const resolvers =
      deps.scope === 'allowlist' ? deps.allowlist.map(a => a.toString().toLowerCase()) : await this.discover(deps);

    const byPair = new Map<string, Set<string>>();
    for (const resolver of resolvers) {
      const entry = await this.readResolver(resolver as ViemAddress);
      if (!entry) {
        continue;
      }
      const key = resolverPairKey(entry.depositPool, entry.depositFeeStore);
      const set = byPair.get(key) ?? new Set<string>();
      set.add(resolver);
      byPair.set(key, set);
    }
    return new ResolverPoolSet(byPair);
  }

  /** Scan `ResolverSignup` into the in-memory set, advancing the persisted cursor. */
  private async discover(deps: ResolverRegistryAllDeps): Promise<string[]> {
    const head = await deps.publicClient.getBlockNumber();
    const start = deps.startBlock ?? 0n;
    const from = await this.scanFrom(deps, start, head);

    const window = deps.logWindow ?? DEFAULT_L1_LOG_WINDOW;
    for (let lo = from; lo <= head; lo += window) {
      const hi = lo + window - 1n > head ? head : lo + window - 1n;
      const logs = await deps.publicClient.getContractEvents({
        address: deps.registry.toString(),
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
    await deps.store.upsertL1Cursor({
      source: LogCursorSources.l1Registry,
      networkName: deps.networkName,
      address: deps.registry,
      blockNumber: head,
      lastPolledAt: new Date(),
    });
    return [...this.discovered];
  }

  /** First scan of a process rebuilds the full set from `start`; later scans resume past the cursor. */
  private async scanFrom(deps: ResolverRegistryAllDeps, start: bigint, head: bigint): Promise<bigint> {
    if (!this.seeded) {
      return start;
    }
    const cursor = await deps.store.getL1Cursor({
      source: LogCursorSources.l1Registry,
      networkName: deps.networkName,
      address: deps.registry,
    });
    const next = (cursor?.blockNumber ?? start) + 1n;
    return next > head ? head + 1n : next;
  }

  private async readResolver(
    resolver: ViemAddress,
  ): Promise<{ depositPool: EthAddress; depositFeeStore: EthAddress } | undefined> {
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
    return {
      depositPool: EthAddress.fromString(entry.depositPool),
      depositFeeStore: EthAddress.fromString(entry.depositFeeStore),
    };
  }
}

function resolverPairKey(depositPool: EthAddress, depositFeeStore: EthAddress): string {
  return `${depositPool.toString().toLowerCase()}:${depositFeeStore.toString().toLowerCase()}`;
}
