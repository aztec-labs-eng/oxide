import { EthAddress } from '@aztec/aztec.js/addresses';

import { AccountRegistryAbi } from '@oxide/l1-contracts';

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
 * - `all`: discover ALL resolvers from the registry's `ResolverOperatorUpdated` events (the registry keeps no
 *   on-chain enumeration), cached for `resolverRefreshMs`.
 */
type ResolverRegistryReaderDeps = ResolverRegistryAllowlistDeps | ResolverRegistryAllDeps;

/** The deposit routers currently served, and which resolver each came from. */
export class ResolverDepositRouterSet {
  constructor(private readonly byDepositRouter: Map<string, Set<string>>) {}

  /**
   * Whether the router is served, plus its resolver when that mapping is unique.
   * `resolver` undefined so the watcher records no single source.
   */
  match(depositRouter: EthAddress): { inScope: boolean; resolver?: string } {
    const resolvers = this.byDepositRouter.get(resolverDepositRouterKey(depositRouter));
    if (!resolvers || resolvers.size === 0) {
      return { inScope: false };
    }
    return { inScope: true, resolver: resolvers.size === 1 ? [...resolvers][0] : undefined };
  }
}

/**
 * Builds the set of in-scope deposit routers from the SIPA resolver registry, sourcing resolvers per
 * the configured scope, then reading each resolver's current entry.
 */
// TODO(benesjan): internal "resolver" naming here predates the on-chain ResolverOperator rename.
export class ResolverRegistryReader {
  private resolverCache?: { resolvers: string[]; expiresAtMs: number };

  constructor(private readonly deps: ResolverRegistryReaderDeps) {}

  async inScopeDepositRouters(): Promise<ResolverDepositRouterSet> {
    const deps = this.deps;
    const resolvers =
      deps.scope === 'allowlist' ? deps.allowlist.map(a => a.toString().toLowerCase()) : await this.readResolvers(deps);

    const byDepositRouter = new Map<string, Set<string>>();
    for (const resolver of resolvers) {
      const entry = await this.readResolver(resolver as ViemAddress);
      if (!entry) {
        continue;
      }
      const key = resolverDepositRouterKey(entry.depositRouter);
      const set = byDepositRouter.get(key) ?? new Set<string>();
      set.add(resolver);
      byDepositRouter.set(key, set);
    }
    return new ResolverDepositRouterSet(byDepositRouter);
  }

  private async readResolvers(deps: ResolverRegistryAllDeps): Promise<string[]> {
    const now = Date.now();
    if (this.resolverCache && now < this.resolverCache.expiresAtMs) {
      return this.resolverCache.resolvers;
    }

    const logs = await deps.publicClient.getContractEvents({
      address: deps.registry.toString(),
      abi: AccountRegistryAbi,
      eventName: 'ResolverOperatorUpdated',
      fromBlock: 'earliest',
      toBlock: 'latest',
    });
    const normalized = [...new Set(logs.map(log => log.args.resolverOperatorAddress).filter(a => !!a) as string[])].map(
      resolver => resolver.toLowerCase(),
    );
    this.resolverCache = {
      resolvers: normalized,
      expiresAtMs: now + Math.max(0, deps.resolverRefreshMs ?? DEFAULT_RESOLVER_REFRESH_MS),
    };
    return normalized;
  }

  private async readResolver(resolver: ViemAddress): Promise<{ depositRouter: EthAddress } | undefined> {
    const entry = await this.deps.publicClient.readContract({
      address: this.deps.registry.toString(),
      abi: AccountRegistryAbi,
      functionName: 'getResolverOperator',
      args: [resolver],
    });
    // An unregistered address returns a zero-initialized struct (empty url).
    if (entry.url.length === 0) {
      return undefined;
    }
    return {
      depositRouter: EthAddress.fromString(entry.depositRouter),
    };
  }
}

function resolverDepositRouterKey(depositRouter: EthAddress): string {
  return depositRouter.toString().toLowerCase();
}
