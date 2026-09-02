import { EthAddress } from '@aztec/aztec.js/addresses';

import { AccountMetadataRegistryAbi } from '@oxide/l1-contracts';

import { describe, expect, it, jest } from '@jest/globals';
import { ContractFunctionRevertedError, encodeErrorResult } from 'viem';

import { ResolverRegistryReader } from './resolver_registry.js';

interface ResolverEntry {
  url: string;
  oxidePortal: string;
  depositFeeStore: string;
}

type FakeClientOpts = {
  resolvers: Record<string, ResolverEntry>;
  resolverList?: EthAddress[];
};

function entry(oxidePortal: EthAddress, depositFeeStore: EthAddress): ResolverEntry {
  return {
    url: 'https://resolver.example',
    oxidePortal: oxidePortal.toString(),
    depositFeeStore: depositFeeStore.toString(),
  };
}

const METADATA_REGISTRY = EthAddress.random().toString();

/** The revert `getResolverOperator` raises for an unregistered address. */
function resolverOperatorNotFound(address: string): ContractFunctionRevertedError {
  return new ContractFunctionRevertedError({
    abi: AccountMetadataRegistryAbi,
    functionName: 'getResolverOperator',
    data: encodeErrorResult({
      abi: AccountMetadataRegistryAbi,
      errorName: 'AccountMetadataRegistry__ResolverOperatorNotFound',
      args: [address as `0x${string}`],
    }),
  });
}

function fakeClient(opts: FakeClientOpts) {
  return {
    readContract: jest.fn(({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
      if (functionName === 'accountMetadataRegistry') {
        return Promise.resolve(METADATA_REGISTRY);
      }
      const address = args![0] as string;
      const e = opts.resolvers[address.toLowerCase()];
      if (!e) {
        return Promise.reject(resolverOperatorNotFound(address));
      }
      return Promise.resolve(e);
    }),
    getContractEvents: jest.fn(() => {
      // One ResolverOperatorUpdated log per (re-)registration; duplicates are expected and deduped by the reader.
      const addresses = (opts.resolverList ?? []).map(r => r.toString());
      return Promise.resolve([...addresses, ...addresses].map(address => ({ args: { resolverOperator: address } })));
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

  it('all scope discovers resolvers from ResolverOperatorUpdated events, deduped', async () => {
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
      expect.objectContaining({ eventName: 'ResolverOperatorUpdated' }),
    );
    // The fake emits two logs for r1 (re-registration); the entry is still read once (plus the pointer read).
    expect(client.readContract).toHaveBeenCalledTimes(2);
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
