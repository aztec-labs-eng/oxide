import { EthAddress } from '@aztec/aztec.js/addresses';

import { AccountMetadataRegistryAbi, readResolverOperator } from '@oxide/l1-contracts';
import { addressKey } from '@oxide/watcher-lib/address-key';
import { findContractCreationBlock, scanWindows } from '@oxide/watcher-lib/log-scan';

import type { PublicClient, Address as ViemAddress } from 'viem';

const DEFAULT_RESOLVER_REFRESH_MS = 600_000; // 10 minutes
const DEFAULT_REGISTRY_SCAN_WINDOW = 1_000n;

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
 *   no on-chain enumeration), scanned in windows from the metadata registry's creation block, cached for
 *   `resolverRefreshMs`.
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
  private registryCreationBlock?: bigint;

  constructor(private readonly deps: ResolverRegistryReaderDeps) {}

  async inScopePools(): Promise<ResolverPoolSet> {
    const deps = this.deps;
    const metadataRegistry = deps.accountMetadataRegistry.toString() as ViemAddress;
    const resolvers =
      deps.scope === 'allowlist' ? deps.allowlist.map(addressKey) : await this.readResolvers(deps, metadataRegistry);

    const byPair = new Map<string, Set<string>>();
    for (const resolver of resolvers) {
      const entry = await this.readResolver(metadataRegistry, resolver as ViemAddress);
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

  private async readResolvers(deps: ResolverRegistryAllDeps, metadataRegistry: ViemAddress): Promise<string[]> {
    const now = Date.now();
    if (this.resolverCache && now < this.resolverCache.expiresAtMs) {
      return this.resolverCache.resolvers;
    }

    const latest = await deps.publicClient.getBlockNumber();
    this.registryCreationBlock ??= await findContractCreationBlock(deps.publicClient, metadataRegistry, latest);
    const range = {
      fromBlock: this.registryCreationBlock,
      toBlock: latest,
      window: deps.logScanWindow ?? DEFAULT_REGISTRY_SCAN_WINDOW,
    };
    const found = new Set<string>();
    for await (const { logs } of scanWindows(range, (fromBlock, toBlock) =>
      deps.publicClient.getContractEvents({
        address: metadataRegistry,
        abi: AccountMetadataRegistryAbi,
        eventName: 'ResolverOperatorUpdated',
        fromBlock,
        toBlock,
      }),
    )) {
      for (const log of logs) {
        if (log.args.resolverOperator) {
          found.add(addressKey(log.args.resolverOperator));
        }
      }
    }
    const normalized = [...found];
    this.resolverCache = {
      resolvers: normalized,
      expiresAtMs: now + Math.max(0, deps.resolverRefreshMs ?? DEFAULT_RESOLVER_REFRESH_MS),
    };
    return normalized;
  }

  private async readResolver(
    metadataRegistry: ViemAddress,
    resolver: ViemAddress,
  ): Promise<{ depositPool: EthAddress; depositFeeStore: EthAddress } | undefined> {
    const entry = await readResolverOperator(this.deps.publicClient, metadataRegistry, resolver);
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
  return `${addressKey(depositPool)}:${addressKey(depositFeeStore)}`;
}
