import { EthAddress } from '@aztec/aztec.js/addresses';

import { SIPA_V1_PROFILE_ID, encodeSipaV1OperatorProfile } from '@oxide/l1-contracts';

import { describe, expect, it, jest } from '@jest/globals';
import type { Address } from 'viem';

import { ResolverRegistryReader } from './resolver_registry.js';

interface ResolverEntry {
  url: string;
  oxidePortal: Address;
  depositFeeStore: Address;
}

type FakeClientOpts = {
  resolvers: Record<string, ResolverEntry>;
  resolverList?: EthAddress[];
};

function entry(oxidePortal: EthAddress, depositFeeStore: EthAddress): ResolverEntry {
  return {
    url: 'https://resolver.example',
    oxidePortal: oxidePortal.toString() as Address,
    depositFeeStore: depositFeeStore.toString() as Address,
  };
}

const EMPTY: ResolverEntry = {
  url: '',
  oxidePortal: EthAddress.ZERO.toString() as Address,
  depositFeeStore: EthAddress.ZERO.toString() as Address,
};

function fakeClient(opts: FakeClientOpts) {
  return {
    readContract: jest.fn(({ args }: { functionName: string; args?: readonly unknown[] }) => {
      const record = opts.resolvers[(args![0] as string).toLowerCase()] ?? EMPTY;
      return Promise.resolve({
        revision: record.url ? 1n : 0n,
        data: record.url
          ? encodeSipaV1OperatorProfile({
              publicKey: { x: 1n, y: 2n },
              l2Address: `0x${'11'.repeat(32)}`,
              ...record,
            })
          : '0x',
      });
    }),
    getContractEvents: jest.fn(() => {
      // One ResolverOperatorUpdated log per (re-)registration; duplicates are expected and deduped by the reader.
      const addresses = (opts.resolverList ?? []).map(r => r.toString());
      return Promise.resolve(
        [...addresses, ...addresses].map(address => ({ args: { operator: address, profileId: SIPA_V1_PROFILE_ID } })),
      );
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

  it('all scope discovers resolvers from OperatorProfileUpdated events, deduped', async () => {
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
    expect(client.getContractEvents).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: 'OperatorProfileUpdated' }),
    );
    // The fake emits two logs for r1 (re-registration); the record is still read once.
    expect(client.readContract).toHaveBeenCalledTimes(1);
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
      expect(client.getContractEvents).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
