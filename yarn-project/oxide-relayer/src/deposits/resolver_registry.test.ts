import { EthAddress } from '@aztec/aztec.js/addresses';

import { describe, expect, it, jest } from '@jest/globals';

import { ResolverRegistryReader } from './resolver_registry.js';

interface ResolverEntry {
  url: string;
  oxidePortal: string;
  depositFeeStore: string;
}

type FakeClientOpts = {
  resolvers: Record<string, ResolverEntry>;
  /** Registrations as [operator, block]; a bare address registers in the registry's first block. */
  resolverList?: Array<EthAddress | [EthAddress, bigint]>;
  latest?: { block: bigint };
};

function entry(oxidePortal: EthAddress, depositFeeStore: EthAddress): ResolverEntry {
  return {
    url: 'https://resolver.example',
    oxidePortal: oxidePortal.toString(),
    depositFeeStore: depositFeeStore.toString(),
  };
}

const METADATA_REGISTRY = EthAddress.random().toString();

const EMPTY: ResolverEntry = {
  url: '',
  oxidePortal: EthAddress.ZERO.toString(),
  depositFeeStore: EthAddress.ZERO.toString(),
};

const REGISTRY_CREATION_BLOCK = 40n;
const LATEST_BLOCK = 1_000n;

function fakeClient(opts: FakeClientOpts) {
  const latest = opts.latest ?? { block: LATEST_BLOCK };
  return {
    readContract: jest.fn(({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === 'accountMetadataRegistry') {
        return Promise.resolve(METADATA_REGISTRY);
      }
      // `resolverOperators` mapping getter: the struct as a tuple.
      const e = opts.resolvers[(args![0] as string).toLowerCase()] ?? EMPTY;
      return Promise.resolve([{ x: 0n, y: 0n }, `0x${'00'.repeat(32)}`, e.url, e.oxidePortal, e.depositFeeStore]);
    }),
    getBlockNumber: jest.fn(() => Promise.resolve(latest.block)),
    getCode: jest.fn(({ blockNumber }: { blockNumber: bigint }) =>
      Promise.resolve(blockNumber >= REGISTRY_CREATION_BLOCK ? '0x60' : undefined),
    ),
    getContractEvents: jest.fn(({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      // One ResolverOperatorUpdated log per (re-)registration; duplicates are expected and deduped by the reader.
      const registrations = (opts.resolverList ?? []).map(r =>
        Array.isArray(r)
          ? { address: r[0].toString(), block: r[1] }
          : { address: r.toString(), block: REGISTRY_CREATION_BLOCK },
      );
      const inRange = registrations.filter(r => r.block >= fromBlock && r.block <= toBlock);
      return Promise.resolve([...inRange, ...inRange].map(({ address }) => ({ args: { resolverOperator: address } })));
    }),
  } as any;
}

describe('ResolverRegistryReader', () => {
  const registry = EthAddress.random();
  const poolA = EthAddress.random();
  const feeStoreA = EthAddress.random();

  it('allowlist scope serves only configured resolvers and reports the unique resolver', async () => {
    const r1 = EthAddress.random();
    const client = fakeClient({ resolvers: { [r1.toString().toLowerCase()]: entry(poolA, feeStoreA) } });
    const reader = new ResolverRegistryReader({
      publicClient: client,
      registry,
      accountMetadataRegistry: EthAddress.fromString(METADATA_REGISTRY),
      scope: 'allowlist',
      allowlist: [r1],
    });

    const pools = await reader.inScopePools();
    expect(pools.match(poolA, feeStoreA)).toEqual({ inScope: true, resolver: r1.toString().toLowerCase() });
    expect(pools.match(poolA, EthAddress.random())).toEqual({ inScope: false });
  });

  it('omits the resolver when several map to the same pair', async () => {
    const r1 = EthAddress.random();
    const r2 = EthAddress.random();
    const client = fakeClient({
      resolvers: {
        [r1.toString().toLowerCase()]: entry(poolA, feeStoreA),
        [r2.toString().toLowerCase()]: entry(poolA, feeStoreA),
      },
    });
    const reader = new ResolverRegistryReader({
      publicClient: client,
      registry,
      accountMetadataRegistry: EthAddress.fromString(METADATA_REGISTRY),
      scope: 'allowlist',
      allowlist: [r1, r2],
    });

    expect(await reader.inScopePools().then(t => t.match(poolA, feeStoreA))).toEqual({
      inScope: true,
      resolver: undefined,
    });
  });

  it('all scope discovers resolvers from ResolverOperatorUpdated events, deduped', async () => {
    const r1 = EthAddress.random();
    const client = fakeClient({
      resolvers: { [r1.toString().toLowerCase()]: entry(poolA, feeStoreA) },
      resolverList: [r1],
    });
    const reader = new ResolverRegistryReader({
      publicClient: client,
      registry,
      accountMetadataRegistry: EthAddress.fromString(METADATA_REGISTRY),
      scope: 'all',
    });

    const pools = await reader.inScopePools();
    expect(pools.match(poolA, feeStoreA)).toEqual({ inScope: true, resolver: r1.toString().toLowerCase() });
    expect(client.getContractEvents).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: 'ResolverOperatorUpdated', fromBlock: REGISTRY_CREATION_BLOCK }),
    );
    expect(
      client.getContractEvents.mock.calls.every(
        ([call]: [{ fromBlock: bigint }]) => call.fromBlock >= REGISTRY_CREATION_BLOCK,
      ),
    ).toBe(true);
    // The fake emits two logs for r1 (re-registration); the entry is still read once.
    expect(client.readContract).toHaveBeenCalledTimes(1);
  });

  it('all scope refreshes the resolver list after the in-memory cache expires', async () => {
    const r1 = EthAddress.random();
    const r2 = EthAddress.random();
    const poolB = EthAddress.random();
    const feeStoreB = EthAddress.random();
    const resolvers: Record<string, ResolverEntry> = { [r1.toString().toLowerCase()]: entry(poolA, feeStoreA) };
    const resolverList: Array<EthAddress | [EthAddress, bigint]> = [r1];
    const latest = { block: LATEST_BLOCK };
    const client = fakeClient({
      resolvers,
      resolverList,
      latest,
    });
    const reader = new ResolverRegistryReader({
      publicClient: client,
      registry,
      accountMetadataRegistry: EthAddress.fromString(METADATA_REGISTRY),
      scope: 'all',
      resolverRefreshMs: 1_000,
    });
    let now = 0;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);

    try {
      expect(await reader.inScopePools().then(t => t.match(poolA, feeStoreA))).toEqual({
        inScope: true,
        resolver: r1.toString().toLowerCase(),
      });

      resolvers[r2.toString().toLowerCase()] = entry(poolB, feeStoreB);
      resolverList.push([r2, 2_500n]);
      latest.block = 3_000n;

      expect(await reader.inScopePools().then(t => t.match(poolB, feeStoreB))).toEqual({ inScope: false });

      now = 1_000;
      const callsBeforeRefresh = client.getContractEvents.mock.calls.length;
      const pools = await reader.inScopePools();
      expect(pools.match(poolA, feeStoreA)).toEqual({ inScope: true, resolver: r1.toString().toLowerCase() });
      expect(pools.match(poolB, feeStoreB)).toEqual({ inScope: true, resolver: r2.toString().toLowerCase() });
      // The refresh scans only the blocks since the first pass (less the reorg holdback), not the full history.
      const refreshCalls = client.getContractEvents.mock.calls.slice(callsBeforeRefresh) as Array<
        [{ fromBlock: bigint; toBlock: bigint }]
      >;
      expect(refreshCalls.length).toBeGreaterThan(0);
      expect(refreshCalls.every(([call]) => call.fromBlock >= LATEST_BLOCK - 64n)).toBe(true);
      expect(refreshCalls[refreshCalls.length - 1][0].toBlock).toBe(3_000n);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
