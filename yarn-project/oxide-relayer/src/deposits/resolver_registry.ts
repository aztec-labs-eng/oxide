import { EthAddress } from '@aztec/aztec.js/addresses';

import { RegistryAbi } from '@oxide/l1-contracts';

import type { PublicClient, Address as ViemAddress } from 'viem';

const DEFAULT_RESOLVER_REFRESH_MS = 600_000; // 10 minutes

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
  /** How often to refresh the resolver address list in `all` scope. Set to 0 to read every time. */
  resolverRefreshMs?: number;
}

/**
 * How the reader sources resolvers:
 * - `allowlist`: serve a fixed set, configured by the operator.
 * - `all`: discover ALL resolvers from the L1 registry's `getResolvers`, cached for `resolverRefreshMs`.
 */
type ResolverRegistryReaderDeps = ResolverRegistryAllowlistDeps | ResolverRegistryAllDeps;

/** The deposit pools currently served, and which resolver each came from. */
export class ResolverPoolSet {
  constructor(private readonly byPool: Map<string, Set<string>>) {}

  /**
   * Whether the pool is served, plus the resolver when exactly one maps to it. Multiple resolvers
   * sharing a pool leave `resolver` undefined so the watcher records no single source.
   */
  match(depositPool: EthAddress): { inScope: boolean; resolver?: string } {
    const resolvers = this.byPool.get(depositPool.toString().toLowerCase());
    if (!resolvers || resolvers.size === 0) {
      return { inScope: false };
    }
    return { inScope: true, resolver: resolvers.size === 1 ? [...resolvers][0] : undefined };
  }
}

/**
 * Builds the set of in-scope deposit pools from the SIPA resolver registry, sourcing resolvers per
 * the configured {@link ResolverRegistryReaderDeps} scope, then reading each resolver's current deposit pool.
 */
export class ResolverRegistryReader {
  private resolverCache?: { resolvers: string[]; expiresAtMs: number };

  constructor(private readonly deps: ResolverRegistryReaderDeps) {}

  async inScopePools(): Promise<ResolverPoolSet> {
    const deps = this.deps;
    const resolvers =
      deps.scope === 'allowlist' ? deps.allowlist.map(a => a.toString().toLowerCase()) : await this.readResolvers(deps);

    const byPool = new Map<string, Set<string>>();
    for (const resolver of resolvers) {
      const entry = await this.readResolver(resolver as ViemAddress);
      if (!entry) {
        continue;
      }
      const set = byPool.get(entry.depositPool) ?? new Set<string>();
      set.add(resolver);
      byPool.set(entry.depositPool, set);
    }
    return new ResolverPoolSet(byPool);
  }

  private async readResolvers(deps: ResolverRegistryAllDeps): Promise<string[]> {
    const now = Date.now();
    if (this.resolverCache && now < this.resolverCache.expiresAtMs) {
      return this.resolverCache.resolvers;
    }

    const resolvers = await deps.publicClient.readContract({
      address: deps.registry.toString(),
      abi: RegistryAbi,
      functionName: 'getResolvers',
    });
    const normalized = resolvers.map(resolver => resolver.toLowerCase());
    this.resolverCache = {
      resolvers: normalized,
      expiresAtMs: now + Math.max(0, deps.resolverRefreshMs ?? DEFAULT_RESOLVER_REFRESH_MS),
    };
    return normalized;
  }

  private async readResolver(resolver: ViemAddress): Promise<{ depositPool: string } | undefined> {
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
    return { depositPool: entry.depositPool.toLowerCase() };
  }
}
