import { EthAddress } from '@aztec/aztec.js/addresses';

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openSqliteStateStore } from '../state/sqlite_store.js';
import { LogCursorSources, type StateStore } from '../state/types.js';
import { ResolverRegistryReader } from './resolver_registry.js';

interface ResolverEntry {
  url: string;
  depositPool: string;
  subsidyManager: string;
}

function entry(depositPool: EthAddress, subsidyManager: EthAddress): ResolverEntry {
  return {
    url: 'https://resolver.example',
    depositPool: depositPool.toString(),
    subsidyManager: subsidyManager.toString(),
  };
}

const EMPTY: ResolverEntry = {
  url: '',
  depositPool: EthAddress.ZERO.toString(),
  subsidyManager: EthAddress.ZERO.toString(),
};

function fakeClient(opts: { resolvers: Record<string, ResolverEntry>; signups?: EthAddress[]; head?: bigint }) {
  return {
    getBlockNumber: jest.fn(() => Promise.resolve(opts.head ?? 100n)),
    getContractEvents: jest.fn(() =>
      Promise.resolve((opts.signups ?? []).map(r => ({ args: { resolver: r.toString() } }))),
    ),
    readContract: jest.fn(({ args }: { args: readonly unknown[] }) =>
      Promise.resolve(opts.resolvers[(args[0] as string).toLowerCase()] ?? EMPTY),
    ),
  } as any;
}

describe('ResolverRegistryReader', () => {
  const registry = EthAddress.random();
  const poolA = EthAddress.random();
  const subA = EthAddress.random();

  it('allowlist scope serves only configured resolvers and reports the unique resolver', async () => {
    const r1 = EthAddress.random();
    const client = fakeClient({ resolvers: { [r1.toString().toLowerCase()]: entry(poolA, subA) } });
    const reader = new ResolverRegistryReader({
      publicClient: client,
      registry,
      scope: 'allowlist',
      allowlist: [r1],
      store: {} as unknown as StateStore,
      networkName: 'anvil',
    });

    const tuples = await reader.inScopeTuples();
    expect(tuples.match(poolA, subA)).toEqual({ inScope: true, resolver: r1.toString().toLowerCase() });
    expect(tuples.match(EthAddress.random(), EthAddress.random())).toEqual({ inScope: false });
  });

  it('omits the resolver when several map to the same tuple', async () => {
    const r1 = EthAddress.random();
    const r2 = EthAddress.random();
    const client = fakeClient({
      resolvers: {
        [r1.toString().toLowerCase()]: entry(poolA, subA),
        [r2.toString().toLowerCase()]: entry(poolA, subA),
      },
    });
    const reader = new ResolverRegistryReader({
      publicClient: client,
      registry,
      scope: 'allowlist',
      allowlist: [r1, r2],
      store: {} as unknown as StateStore,
      networkName: 'anvil',
    });

    expect(await reader.inScopeTuples().then(t => t.match(poolA, subA))).toEqual({
      inScope: true,
      resolver: undefined,
    });
  });

  it('all scope discovers resolvers from signup events and persists the cursor', async () => {
    await withStore(async store => {
      const r1 = EthAddress.random();
      const client = fakeClient({
        resolvers: { [r1.toString().toLowerCase()]: entry(poolA, subA) },
        signups: [r1],
        head: 250n,
      });
      const reader = new ResolverRegistryReader({
        publicClient: client,
        registry,
        scope: 'all',
        allowlist: [],
        store,
        networkName: 'anvil',
      });

      const tuples = await reader.inScopeTuples();
      expect(tuples.match(poolA, subA)).toEqual({ inScope: true, resolver: r1.toString().toLowerCase() });

      const cursor = await store.getL1Cursor({
        source: LogCursorSources.l1Registry,
        networkName: 'anvil',
        address: registry,
      });
      expect(cursor?.blockNumber).toBe(250n);
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-resolver-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'));
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
