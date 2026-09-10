import { EthAddress } from '@aztec/aztec.js/addresses';

import { AccountMetadataRegistryAbi, readResolverOperator } from '@oxide/l1-contracts';
import { addressKey } from '@oxide/watcher-lib/address-key';
import { findContractCreationBlock, scanWindows } from '@oxide/watcher-lib/log-scan';

import type { PublicClient, Address as ViemAddress } from 'viem';

const DEFAULT_RESOLVER_REFRESH_MS = 600_000; // 10 minutes
const DEFAULT_REGISTRY_SCAN_WINDOW = 1_000n;
/** Blocks re-read below the last scanned block on a refresh, so a reorg cannot hide a registration. */
const REGISTRY_RESCAN_HOLDBACK = 64n;

interface ResolverRegistryReaderBaseDeps {
  publicClient: PublicClient;
  /** NameRegistry the deployment was built against. */
  registry: EthAddress;
  /** AccountMetadataRegistry the deployment was built against; operator entries are read from it. */
  accountMetadataRegistry: EthAddress;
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
  /** Blocks per `eth_getLogs` call over the registry's events; a window the provider caps is retried at half its span. */
  logScanWindow?: bigint;
}

/**
 * How the reader sources resolvers:
 * - `allowlist`: serve a fixed set, configured by the operator.
 * - `all`: discover ALL resolvers from the metadata registry's `ResolverOperatorUpdated` events (the registry keeps
 *   no on-chain enumeration): the first read scans from the metadata registry's creation block, each later read only
 *   the blocks since the last scan (less a reorg holdback), and the set only grows because the registry has no
 *   operator removal. Cached for `resolverRefreshMs`.
 */
type ResolverRegistryReaderDeps = ResolverRegistryAllowlistDeps | ResolverRegistryAllDeps;

/**
 * The deposit pools currently served, and which resolver each came from.
 *
 * This used to key on the `(pool, fee store)` pair, which made the fee store a second leg a squatting operator had
 * to match before its records would be swept. The fee store is gone — it is an implementation immutable now — so
 * only the pool is left, and the operator record carries nothing to put in its place: it holds a pool, a gateway
 * URL, a public key and an L2 address, but no implementation. The filter is therefore genuinely narrower than it
 * was, not renamed. Restoring a second leg means adding the implementation to `ResolverOperator`.
 */
export class ResolverPoolSet {
  constructor(private readonly byPool: Map<string, Set<string>>) {}

  /**
   * Whether the pool is served, plus the resolver when exactly one maps to it. Multiple resolvers sharing a pool
   * leave `resolver` undefined so the watcher records no single source.
   */
  match(depositPool: EthAddress): { inScope: boolean; resolver?: string } {
    const resolvers = this.byPool.get(addressKey(depositPool));
    if (!resolvers || resolvers.size === 0) {
      return { inScope: false };
    }
    return { inScope: true, resolver: resolvers.size === 1 ? [...resolvers][0] : undefined };
  }
}

/**
 * Builds the set of in-scope deposit pools from the SIPA resolver registry, sourcing resolvers per the configured
 * scope, then reading each resolver's current entry.
 */
// TODO(benesjan): internal "resolver" naming here predates the on-chain ResolverOperator rename.
export class ResolverRegistryReader {
  private readonly found = new Set<string>();
  private scannedThrough?: bigint;
  private cacheExpiresAtMs?: number;

  constructor(private readonly deps: ResolverRegistryReaderDeps) {}

  async inScopePools(): Promise<ResolverPoolSet> {
    const deps = this.deps;
    const metadataRegistry = deps.accountMetadataRegistry.toString() as ViemAddress;
    const resolvers =
      deps.scope === 'allowlist' ? deps.allowlist.map(addressKey) : await this.readResolvers(deps, metadataRegistry);

    const byPool = new Map<string, Set<string>>();
    for (const resolver of resolvers) {
      const entry = await this.readResolver(metadataRegistry, resolver as ViemAddress);
      if (!entry) {
        continue;
      }
      const key = addressKey(entry.depositPool);
      const set = byPool.get(key) ?? new Set<string>();
      set.add(resolver);
      byPool.set(key, set);
    }
    return new ResolverPoolSet(byPool);
  }

  private async readResolvers(deps: ResolverRegistryAllDeps, metadataRegistry: ViemAddress): Promise<string[]> {
    const now = Date.now();
    if (this.cacheExpiresAtMs !== undefined && now < this.cacheExpiresAtMs) {
      return [...this.found];
    }

    const latest = await deps.publicClient.getBlockNumber();
    const fromBlock =
      this.scannedThrough === undefined
        ? await findContractCreationBlock(deps.publicClient, metadataRegistry, latest)
        : this.scannedThrough + 1n > REGISTRY_RESCAN_HOLDBACK
          ? this.scannedThrough + 1n - REGISTRY_RESCAN_HOLDBACK
          : 0n;
    if (fromBlock <= latest) {
      const range = { fromBlock, toBlock: latest, window: deps.logScanWindow ?? DEFAULT_REGISTRY_SCAN_WINDOW };
      const found = new Set<string>();
      for await (const { logs } of scanWindows(range, (from, to) =>
        deps.publicClient.getContractEvents({
          address: metadataRegistry,
          abi: AccountMetadataRegistryAbi,
          eventName: 'ResolverOperatorUpdated',
          fromBlock: from,
          toBlock: to,
        }),
      )) {
        for (const log of logs) {
          if (log.args.resolverOperator) {
            found.add(addressKey(log.args.resolverOperator));
          }
        }
      }
      found.forEach(address => this.found.add(address));
      this.scannedThrough = latest;
    }
    this.cacheExpiresAtMs = now + Math.max(0, deps.resolverRefreshMs ?? DEFAULT_RESOLVER_REFRESH_MS);
    return [...this.found];
  }

  private async readResolver(
    metadataRegistry: ViemAddress,
    resolver: ViemAddress,
  ): Promise<{ depositPool: EthAddress } | undefined> {
    const entry = await readResolverOperator(this.deps.publicClient, metadataRegistry, resolver);
    if (entry.url.length === 0) {
      return undefined;
    }
    // TODO(benesjan): the record field is now `oxidePortal`; the relayer-side "depositPool" naming is stale.
    return { depositPool: EthAddress.fromString(entry.oxidePortal) };
  }
}
