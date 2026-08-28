import { EthAddress } from '@aztec/aztec.js/addresses';

import { AccountRegistryAbi, SIPA_V1_PROFILE_ID, readResolverOperator } from '@oxide/l1-contracts';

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
 * - `all`: discover all resolvers from the registry's `OperatorProfileUpdated` events (the registry keeps no
 *   on-chain enumeration), cached for `resolverRefreshMs`.
 */
type ResolverRegistryReaderDeps = ResolverRegistryAllowlistDeps | ResolverRegistryAllDeps;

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
 * Builds the set of in-scope deposit pool / fee-store pairs from the SIPA resolver registry, sourcing resolvers per
 * the configured scope, then reading each resolver's current entry.
 */
// TODO(benesjan): internal "resolver" naming here predates the on-chain ResolverOperator rename.
export class ResolverRegistryReader {
  private resolverCache?: { resolvers: string[]; expiresAtMs: number };

  constructor(private readonly deps: ResolverRegistryReaderDeps) {}

  async inScopePools(): Promise<ResolverPoolSet> {
    const deps = this.deps;
    const resolvers =
      deps.scope === 'allowlist' ? deps.allowlist.map(a => a.toString().toLowerCase()) : await this.readResolvers(deps);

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

  private async readResolvers(deps: ResolverRegistryAllDeps): Promise<string[]> {
    const now = Date.now();
    if (this.resolverCache && now < this.resolverCache.expiresAtMs) {
      return this.resolverCache.resolvers;
    }

    const logs = await deps.publicClient.getContractEvents({
      address: deps.registry.toString(),
      abi: AccountRegistryAbi,
      eventName: 'OperatorProfileUpdated',
      fromBlock: 'earliest',
      toBlock: 'latest',
    });
    const normalized = [
      ...new Set(
        logs
          .filter(log => log.args.profileId === SIPA_V1_PROFILE_ID)
          .map(log => log.args.operator)
          .filter(a => !!a) as string[],
      ),
    ].map(resolver => resolver.toLowerCase());
    this.resolverCache = {
      resolvers: normalized,
      expiresAtMs: now + Math.max(0, deps.resolverRefreshMs ?? DEFAULT_RESOLVER_REFRESH_MS),
    };
    return normalized;
  }

  private async readResolver(
    resolver: ViemAddress,
  ): Promise<{ depositPool: EthAddress; depositFeeStore: EthAddress } | undefined> {
    const entry = await readResolverOperator(
      this.deps.publicClient,
      this.deps.registry.toString(),
      resolver,
      SIPA_V1_PROFILE_ID,
    );
    // An unregistered address returns a zero-initialized struct (empty url).
    if (entry.url.length === 0) {
      return undefined;
    }
    // TODO(benesjan): the record field is now `oxidePortal`; the relayer-side "depositPool" naming is stale.
    return {
      depositPool: EthAddress.fromString(entry.oxidePortal),
      depositFeeStore: EthAddress.fromString(entry.depositFeeStore),
    };
  }
}

function resolverPairKey(depositPool: EthAddress, depositFeeStore: EthAddress): string {
  return `${depositPool.toString().toLowerCase()}:${depositFeeStore.toString().toLowerCase()}`;
}
