import { describe, expect, it } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { type MonitoredOperation, SqliteOperationStore } from './sqlite_operation_store.js';

async function withStore(fn: (store: SqliteOperationStore, file: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'watcher-lib-operation-store-'));
  const file = path.join(dir, 'operations.sqlite3');
  const store = await SqliteOperationStore.open(file);
  try {
    await fn(store, file);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const WITHDRAWAL: MonitoredOperation = {
  operationId: '0x01',
  kind: 'withdrawal',
  portal: '0xportal',
  l2TxHash: '0xaa',
  firstSeenAt: 100,
  firstSeenBlock: 1_000,
  messageHash: '0xmessage',
};

const SWAP: MonitoredOperation = {
  operationId: '0x02',
  kind: 'swap',
  portal: '0xportal',
  l2TxHash: '0xaa',
  firstSeenAt: 110,
  firstSeenBlock: 1_001,
  escrow: '0xescrow',
  factory: '0xfactory',
};

describe('SqliteOperationStore', () => {
  it('keeps the first record of an operation and lists it until it settles', async () => {
    await withStore(async store => {
      await store.insert([WITHDRAWAL, SWAP]);
      await store.insert([{ ...WITHDRAWAL, firstSeenAt: 999 }]);

      expect(await store.listOpen()).toEqual(expect.arrayContaining([WITHDRAWAL, SWAP]));

      await store.markSettled(WITHDRAWAL.operationId, 200);
      expect(await store.listOpen()).toEqual([SWAP]);
    });
  });

  it('prunes only settled operations older than the cutoff', async () => {
    await withStore(async store => {
      await store.insert([WITHDRAWAL, SWAP]);
      await store.markSettled(WITHDRAWAL.operationId, 200);

      expect(await store.pruneSettledBefore(150)).toBe(0);
      expect(await store.pruneSettledBefore(300)).toBe(1);
      expect(await store.listOpen()).toEqual([SWAP]);
    });
  });

  it('persists one cursor per broadcaster across a reopen', async () => {
    await withStore(async (store, file) => {
      expect(await store.getCursor('0xB')).toBeUndefined();
      await store.setCursor('0xB', 10);
      await store.setCursor('0xb', 12);
      const reopened = await SqliteOperationStore.open(file);
      try {
        expect(await reopened.getCursor('0xB')).toBe(12);
      } finally {
        await reopened.close();
      }
    });
  });
});
