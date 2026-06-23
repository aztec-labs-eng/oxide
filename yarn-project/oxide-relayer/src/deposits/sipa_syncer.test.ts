import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import { LogCursorSources, type StateStore } from '../state/types.js';
import { DEPOSIT_CREATION_ARGS_TAG } from './publisher_log.js';
import type { ResolverRegistryReader } from './resolver_registry.js';
import { SIPASyncer } from './sipa_syncer.js';

const RECIPIENT_HASH = Fr.random();
const RECOVERY = EthAddress.random();
const POOL = EthAddress.random();
const RESOLVER = EthAddress.random();
const SIPA = EthAddress.random();

function logData(): Fr[] {
  return [Fr.random(), DEPOSIT_CREATION_ARGS_TAG, RECIPIENT_HASH, RECOVERY.toField(), POOL.toField()];
}

function fakeNode(head: number, proven: number = head) {
  return {
    getBlockNumber: jest.fn(() => Promise.resolve(head)),
    getProvenBlockNumber: jest.fn(() => Promise.resolve(proven)),
    getBlockHeader: jest.fn(() => Promise.resolve({ hash: () => Promise.resolve(undefined) })),
    getPrivateLogsByTags: jest.fn((_tags: unknown, page: number = 0) =>
      Promise.resolve(
        page === 0 ? [[{ logData: logData(), txHash: { toString: () => '0xtx' }, blockNumber: 5 }]] : [[]],
      ),
    ),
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
    l2Publisher: AztecAddress.fromBigInt(7n),
    rollupVersion: 4n,
    networkName: 'rollup-4',
  });
}

describe('SIPASyncer', () => {
  it('upserts an in-scope SIPA and advances the cursor', async () => {
    await withStore(async store => {
      const discovered = await buildSyncer(store, true).runOnce();
      expect(discovered).toBe(1);

      const known = await store.getKnownSIPA(SIPA.toString());
      expect(known).toMatchObject({
        depositAddress: EthAddress.fromString(SIPA.toString()).toString(),
        depositPool: EthAddress.fromString(POOL.toString()).toString(),
        rollupVersion: 4n,
        resolver: EthAddress.fromString(RESOLVER.toString()).toString(),
        l2LogId: '5:0xtx:0',
      });

      const cursor = await store.getL2Cursor({
        source: LogCursorSources.l2Publisher,
        networkName: 'rollup-4',
        address: AztecAddress.fromBigInt(7n),
      });
      expect(cursor?.blockNumber).toBe(10n);
      expect(cursor?.logOffset).toBe(1n);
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

  it('processes an unproven log but only commits the offset once it is proven', async () => {
    await withStore(async store => {
      const key = {
        source: LogCursorSources.l2Publisher,
        networkName: 'rollup-4',
        address: AztecAddress.fromBigInt(7n),
      };

      // Log is at block 5; proven tip is 4, so it is processed (idempotently) but not yet counted in the offset.
      const discovered = await buildSyncer(store, true, 10, 4).runOnce();
      expect(discovered).toBe(1);
      await expect(store.getL2Cursor(key)).resolves.toMatchObject({ blockNumber: 4n, logOffset: 0n });

      // Proven tip catches up to the log's block: the offset advances to count it.
      await buildSyncer(store, true, 10, 6).runOnce();
      await expect(store.getL2Cursor(key)).resolves.toMatchObject({ blockNumber: 6n, logOffset: 1n });
    });
  });

  it('skips a pool that is not in scope', async () => {
    await withStore(async store => {
      const discovered = await buildSyncer(store, false).runOnce();
      expect(discovered).toBe(0);
      await expect(store.listKnownSIPAs()).resolves.toHaveLength(0);

      const cursor = await store.getL2Cursor({
        source: LogCursorSources.l2Publisher,
        networkName: 'rollup-4',
        address: AztecAddress.fromBigInt(7n),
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
