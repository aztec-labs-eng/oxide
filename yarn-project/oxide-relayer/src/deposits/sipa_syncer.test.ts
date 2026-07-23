import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockHash } from '@aztec/stdlib/block';

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import { LogCursorSources, type StateStore } from '../state/types.js';
import type { ResolverRegistryReader } from './resolver_registry.js';
import { SIPASyncer } from './sipa_syncer.js';

const RECIPIENT_HASH = Fr.random();
const RECOVERY = EthAddress.random();
const POOL = EthAddress.random();
const FEE_STORE = EthAddress.random();
const RESOLVER = EthAddress.random();
const SIPA = EthAddress.random();
const SILOED_SIPA_BROADCAST_TAG = Fr.random();

function logData(): Fr[] {
  return [
    SILOED_SIPA_BROADCAST_TAG,
    RECIPIENT_HASH,
    RECOVERY.toField(),
    POOL.toField(),
    FEE_STORE.toField(),
    new Fr(1n),
  ];
}

function fakeNode(head: number, proven: number) {
  return {
    getBlockNumber: jest.fn((status?: string) => Promise.resolve(status === 'proven' ? proven : head)),
    getBlock: jest.fn(() => Promise.resolve({ hash: BlockHash.random() })),
    getPrivateLogsByTags: jest.fn((query: { fromBlock: number; toBlock: number }) => {
      const logs =
        query.fromBlock <= 5 && query.toBlock > 5
          ? [{ logData: logData(), txHash: { toString: () => '0xtx' }, blockNumber: 5, logIndexWithinTx: 0 }]
          : [];
      return Promise.resolve([logs]);
    }),
  } as unknown as AztecNode;
}

function fakePublicClient() {
  return { readContract: jest.fn(() => Promise.resolve(SIPA.toString())) } as any;
}

function fakeResolverReader(inScope: boolean): ResolverRegistryReader {
  return {
    inScopePools: () =>
      Promise.resolve({
        match: () => (inScope ? { inScope: true, resolver: RESOLVER.toString() } : { inScope: false }),
      }),
  } as unknown as ResolverRegistryReader;
}

function buildSyncer(store: StateStore, inScope: boolean, head = 10, proven = head): SIPASyncer {
  return new SIPASyncer({
    node: fakeNode(head, proven),
    publicClient: fakePublicClient(),
    store,
    resolverReader: fakeResolverReader(inScope),
    registry: EthAddress.random(),
    sipaBroadcaster: AztecAddress.fromBigIntUnsafe(7n),
    rollupVersion: 4n,
    networkName: 'rollup-4',
  });
}

describe('SIPASyncer', () => {
  it('upserts an in-scope SIPA and advances the cursor', async () => {
    await withStore(async store => {
      const discovered = await buildSyncer(store, true).runOnce();
      expect(discovered).toBe(1);

      const known = await store.getKnownSIPA(SIPA);
      expect(known).toMatchObject({
        sipa: SIPA,
        depositPool: POOL,
        depositFeeStore: FEE_STORE,
        rollupVersion: 4n,
        resolver: RESOLVER,
        resweepable: true,
        l2LogId: '5:0xtx:0',
      });

      const cursor = await store.getL2Cursor({
        source: LogCursorSources.sipaBroadcaster,
        networkName: 'rollup-4',
        address: AztecAddress.fromBigIntUnsafe(7n),
      });
      expect(cursor?.blockNumber).toBe(10n);
    });
  });

  it('is idempotent on re-scan (cursor blocks re-processing)', async () => {
    await withStore(async store => {
      await buildSyncer(store, true).runOnce();
      const second = await buildSyncer(store, true).runOnce();
      expect(second).toBe(0);
      await expect(store.listKnownSIPAs()).resolves.toHaveLength(1);
    });
  });

  it('discovers an unproven broadcast and commits only the proven cursor', async () => {
    await withStore(async store => {
      const key = {
        source: LogCursorSources.sipaBroadcaster,
        networkName: 'rollup-4',
        address: AztecAddress.fromBigIntUnsafe(7n),
      };

      const discovered = await buildSyncer(store, true, 10, 4).runOnce();
      expect(discovered).toBe(1);
      await expect(store.getKnownSIPA(SIPA)).resolves.toBeDefined();
      await expect(store.getL2Cursor(key)).resolves.toMatchObject({ blockNumber: 4n });

      await expect(buildSyncer(store, true, 10, 6).runOnce()).resolves.toBe(1);
      await expect(store.listKnownSIPAs()).resolves.toHaveLength(1);
      await expect(store.getL2Cursor(key)).resolves.toMatchObject({ blockNumber: 6n });
    });
  });

  it('does not revive a retired SIPA when the unproven window is re-scanned', async () => {
    await withStore(async store => {
      // The broadcast at block 5 stays past the proven tip, so every poll re-scans it.
      await buildSyncer(store, true, 10, 4).runOnce();
      await store.retireKnownSIPA(SIPA);

      await buildSyncer(store, true, 10, 4).runOnce();
      const known = await store.getKnownSIPA(SIPA);
      expect(known?.retiredAt).toBeDefined();
    });
  });

  it('clamps the cursor to head when the proven tip overtakes it', async () => {
    await withStore(async store => {
      // Proven tip read after head can be ahead of it; committing past head would skip unqueried blocks.
      await buildSyncer(store, true, 10, 12).runOnce();
      const cursor = await store.getL2Cursor({
        source: LogCursorSources.sipaBroadcaster,
        networkName: 'rollup-4',
        address: AztecAddress.fromBigIntUnsafe(7n),
      });
      expect(cursor?.blockNumber).toBe(10n);
    });
  });

  it('skips a pool that is not in scope', async () => {
    await withStore(async store => {
      const discovered = await buildSyncer(store, false).runOnce();
      expect(discovered).toBe(0);
      await expect(store.listKnownSIPAs()).resolves.toHaveLength(0);

      const cursor = await store.getL2Cursor({
        source: LogCursorSources.sipaBroadcaster,
        networkName: 'rollup-4',
        address: AztecAddress.fromBigIntUnsafe(7n),
      });
      expect(cursor?.blockNumber).toBe(10n);
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-sipa-sync-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
