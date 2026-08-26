import { EthAddress } from '@aztec/aztec.js/addresses';

import { describe, expect, it, jest } from '@jest/globals';

import { ResolverRegistryReader } from './resolver_registry.js';

interface ResolverEntry {
  url: string;
  depositRouter: string;
}

type FakeClientOpts = {
  resolvers: Record<string, ResolverEntry>;
  resolverList?: EthAddress[];
};

function entry(depositRouter: EthAddress): ResolverEntry {
  return {
    url: 'https://resolver.example',
    depositRouter: depositRouter.toString(),
  };
}

const EMPTY: ResolverEntry = {
  url: '',
  depositRouter: EthAddress.ZERO.toString(),
};

function fakeClient(opts: FakeClientOpts) {
  return {
    readContract: jest.fn(({ args }: { functionName: string; args?: readonly unknown[] }) => {
      return Promise.resolve(opts.resolvers[(args![0] as string).toLowerCase()] ?? EMPTY);
    }),
    getContractEvents: jest.fn(() => {
      // One ResolverOperatorUpdated log per (re-)registration; duplicates are expected and deduped by the reader.
      const addresses = (opts.resolverList ?? []).map(r => r.toString());
      return Promise.resolve(
        [...addresses, ...addresses].map(address => ({ args: { resolverOperatorAddress: address } })),
      );
    }),
  } as any;
}

describe('ResolverRegistryReader', () => {
  const registry = EthAddress.random();
  const poolA = EthAddress.random();

  it('allowlist scope serves only configured resolvers and reports the unique resolver', async () => {
    const r1 = EthAddress.random();
    const client = fakeClient({ resolvers: { [r1.toString().toLowerCase()]: entry(poolA) } });
    const reader = new ResolverRegistryReader({
      publicClient: client,
      registry,
      scope: 'allowlist',
      allowlist: [r1],
    });

    const depositRouters = await reader.inScopeDepositRouters();
    expect(depositRouters.match(poolA)).toEqual({ inScope: true, resolver: r1.toString().toLowerCase() });
    expect(depositRouters.match(EthAddress.random())).toEqual({ inScope: false });
  });

  it('omits the resolver when several map to the same pair', async () => {
    const r1 = EthAddress.random();
    const r2 = EthAddress.random();
    const client = fakeClient({
      resolvers: {
        [r1.toString().toLowerCase()]: entry(poolA),
        [r2.toString().toLowerCase()]: entry(poolA),
      },
    });
    const reader = new ResolverRegistryReader({
      publicClient: client,
      registry,
      scope: 'allowlist',
      allowlist: [r1, r2],
    });

    expect(await reader.inScopeDepositRouters().then(t => t.match(poolA))).toEqual({
      inScope: true,
      resolver: undefined,
    });
  });

  it('all scope discovers resolvers from ResolverOperatorUpdated events, deduped', async () => {
    const r1 = EthAddress.random();
    const client = fakeClient({
      resolvers: { [r1.toString().toLowerCase()]: entry(poolA) },
      resolverList: [r1],
    });
    const reader = new ResolverRegistryReader({
      publicClient: client,
      registry,
      scope: 'all',
    });

    const depositRouters = await reader.inScopeDepositRouters();
    expect(depositRouters.match(poolA)).toEqual({ inScope: true, resolver: r1.toString().toLowerCase() });
    expect(client.getContractEvents).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: 'ResolverOperatorUpdated' }),
    );
    // The fake emits two logs for r1 (re-registration); the record is still read once.
    expect(client.readContract).toHaveBeenCalledTimes(1);
  });

  it('all scope refreshes the resolver list after the in-memory cache expires', async () => {
    const r1 = EthAddress.random();
    const r2 = EthAddress.random();
    const poolB = EthAddress.random();
    const resolvers: Record<string, ResolverEntry> = { [r1.toString().toLowerCase()]: entry(poolA) };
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
      expect(await reader.inScopeDepositRouters().then(t => t.match(poolA))).toEqual({
        inScope: true,
        resolver: r1.toString().toLowerCase(),
      });

      resolvers[r2.toString().toLowerCase()] = entry(poolB);
      resolverList.push(r2);

      expect(await reader.inScopeDepositRouters().then(t => t.match(poolB))).toEqual({ inScope: false });

      now = 1_000;
      const depositRouters = await reader.inScopeDepositRouters();
      expect(depositRouters.match(poolA)).toEqual({ inScope: true, resolver: r1.toString().toLowerCase() });
      expect(depositRouters.match(poolB)).toEqual({ inScope: true, resolver: r2.toString().toLowerCase() });
      expect(client.getContractEvents).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
