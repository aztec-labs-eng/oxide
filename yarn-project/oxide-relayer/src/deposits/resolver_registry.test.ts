import { EthAddress } from '@aztec/aztec.js/addresses';

import { describe, expect, it, jest } from '@jest/globals';

import { ResolverRegistryReader } from './resolver_registry.js';

interface ResolverEntry {
  url: string;
  depositPool: string;
  depositFeeStore: string;
}

type FakeClientOpts = {
  resolvers: Record<string, ResolverEntry>;
  resolverList?: EthAddress[];
};

function entry(depositPool: EthAddress, depositFeeStore: EthAddress): ResolverEntry {
  return {
    url: 'https://resolver.example',
    depositPool: depositPool.toString(),
    depositFeeStore: depositFeeStore.toString(),
  };
}

const EMPTY: ResolverEntry = {
  url: '',
  depositPool: EthAddress.ZERO.toString(),
  depositFeeStore: EthAddress.ZERO.toString(),
};

function fakeClient(opts: FakeClientOpts) {
  return {
    readContract: jest.fn(({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === 'getResolverOperators') {
        return Promise.resolve((opts.resolverList ?? []).map(r => r.toString()));
      }
      return Promise.resolve(opts.resolvers[(args![0] as string).toLowerCase()] ?? EMPTY);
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
      scope: 'allowlist',
      allowlist: [r1, r2],
    });

    expect(await reader.inScopePools().then(t => t.match(poolA, feeStoreA))).toEqual({
      inScope: true,
      resolver: undefined,
    });
  });

  it('all scope reads resolvers from the registry getter', async () => {
    const r1 = EthAddress.random();
    const client = fakeClient({
      resolvers: { [r1.toString().toLowerCase()]: entry(poolA, feeStoreA) },
      resolverList: [r1],
    });
    const reader = new ResolverRegistryReader({
      publicClient: client,
      registry,
      scope: 'all',
    });

    const pools = await reader.inScopePools();
    expect(pools.match(poolA, feeStoreA)).toEqual({ inScope: true, resolver: r1.toString().toLowerCase() });
    expect(client.readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: 'getResolverOperators' }));
  });

  it('all scope refreshes the resolver list after the in-memory cache expires', async () => {
    const r1 = EthAddress.random();
    const r2 = EthAddress.random();
    const poolB = EthAddress.random();
    const feeStoreB = EthAddress.random();
    const resolvers: Record<string, ResolverEntry> = { [r1.toString().toLowerCase()]: entry(poolA, feeStoreA) };
    const resolverList = [r1];
    const client = fakeClient({
      resolvers,
      resolverList,
    });
    const reader = new ResolverRegistryReader({
      publicClient: client,
      registry,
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
      resolverList.push(r2);

      expect(await reader.inScopePools().then(t => t.match(poolB, feeStoreB))).toEqual({ inScope: false });

      now = 1_000;
      const pools = await reader.inScopePools();
      expect(pools.match(poolA, feeStoreA)).toEqual({ inScope: true, resolver: r1.toString().toLowerCase() });
      expect(pools.match(poolB, feeStoreB)).toEqual({ inScope: true, resolver: r2.toString().toLowerCase() });
      expect(getResolversCallCount(client)).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

function getResolversCallCount(client: ReturnType<typeof fakeClient>): number {
  return client.readContract.mock.calls.filter(
    (mockCall: [{ functionName: string }]) => mockCall[0].functionName === 'getResolverOperators',
  ).length;
}
