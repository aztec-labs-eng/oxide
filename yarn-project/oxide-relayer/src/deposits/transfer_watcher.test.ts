import { EthAddress } from '@aztec/aztec.js/addresses';

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openSqliteStateStore } from '../state/sqlite_store.js';
import { type KnownSipa, LogCursorSources, type StateStore } from '../state/types.js';
import { SipaTransferWatcher } from './transfer_watcher.js';

const SIPA = EthAddress.random().toString();
const OTHER = EthAddress.random().toString();
const TOKEN = EthAddress.random();

const KNOWN_SIPA: KnownSipa = {
  registry: EthAddress.random().toString(),
  l2Publisher: `0x${'22'.repeat(32)}`,
  l2LogId: '5:0xtx:0',
  recipientHash: `0x${'ab'.repeat(32)}`,
  recoveryAddress: EthAddress.random().toString(),
  rollupVersion: 4n,
  depositPool: EthAddress.random().toString(),
  subsidyManager: EthAddress.random().toString(),
  depositAddress: SIPA,
};

function transfer(to: string, txHash: string, logIndex: number, blockNumber: bigint) {
  return { args: { to }, transactionHash: txHash, logIndex, blockNumber };
}

function fakeClient(head: bigint, canned: ReturnType<typeof transfer>[]) {
  return {
    getBlockNumber: jest.fn(() => Promise.resolve(head)),
    getContractEvents: jest.fn(
      ({ args, fromBlock, toBlock }: { args: { to: string[] }; fromBlock: bigint; toBlock: bigint }) => {
        const wanted = new Set(args.to.map(a => a.toLowerCase()));
        return Promise.resolve(
          canned.filter(
            l => wanted.has(l.args.to.toLowerCase()) && l.blockNumber >= fromBlock && l.blockNumber <= toBlock,
          ),
        );
      },
    ),
  } as any;
}

describe('SipaTransferWatcher', () => {
  it('advances the discovery cursor to head when no SIPAs are known', async () => {
    await withStore(async store => {
      const watcher = new SipaTransferWatcher({
        publicClient: fakeClient(10_000n, []),
        store,
        token: TOKEN,
        chainId: 1n,
        networkName: 'anvil',
      });

      await watcher.runOnce();

      const cursor = await store.getL1Cursor({
        source: LogCursorSources.l1TransferDiscovery,
        networkName: 'anvil',
        address: TOKEN,
      });
      expect(cursor?.blockNumber).toBe(10_000n);
    });
  });

  it('records transfers to known SIPAs only and advances the cursor', async () => {
    await withStore(async store => {
      await store.upsertKnownSipa(KNOWN_SIPA);
      const normalizedSipa = EthAddress.fromString(SIPA).toString();
      const canned = [
        transfer(normalizedSipa, `0x${'ab'.repeat(32)}`, 0, 5n),
        transfer(EthAddress.fromString(OTHER).toString(), `0x${'cd'.repeat(32)}`, 1, 6n),
      ];
      const watcher = new SipaTransferWatcher({
        publicClient: fakeClient(10n, canned),
        store,
        token: TOKEN,
        chainId: 1n,
        networkName: 'anvil',
      });

      await watcher.runOnce();

      const sweeps = await store.listPendingSipaSweeps();
      expect(sweeps).toHaveLength(1);
      expect(sweeps[0]).toMatchObject({
        id: `1:0x${'ab'.repeat(32)}:0`,
        depositAddress: EthAddress.fromString(SIPA).toString(),
        token: TOKEN.toString(),
        block: 5n,
        logIndex: 0,
      });

      const cursor = await store.getL1Cursor({
        source: LogCursorSources.l1TransferDiscovery,
        networkName: 'anvil',
        address: TOKEN,
      });
      expect(cursor?.blockNumber).toBe(10n);
    });
  });

  it('is idempotent when a fresh watcher re-scans the same transfer', async () => {
    await withStore(async store => {
      await store.upsertKnownSipa(KNOWN_SIPA);
      const canned = [transfer(EthAddress.fromString(SIPA).toString(), `0x${'ab'.repeat(32)}`, 0, 5n)];

      await new SipaTransferWatcher({
        publicClient: fakeClient(10n, canned),
        store,
        token: TOKEN,
        chainId: 1n,
        networkName: 'anvil',
      }).runOnce();

      // A fresh instance back-scans the covered range; the duplicate transfer must not create a second row.
      await new SipaTransferWatcher({
        publicClient: fakeClient(10n, canned),
        store,
        token: TOKEN,
        chainId: 1n,
        networkName: 'anvil',
      }).runOnce();

      await expect(store.listPendingSipaSweeps()).resolves.toHaveLength(1);
    });
  });

  it('limits fresh-SIPA back-scan to roughly one day of L1 blocks', async () => {
    await withStore(async store => {
      await store.upsertKnownSipa(KNOWN_SIPA);
      await store.upsertL1Cursor({
        source: LogCursorSources.l1TransferDiscovery,
        networkName: 'anvil',
        address: TOKEN,
        blockNumber: 10_000n,
      });

      const sipa = EthAddress.fromString(SIPA).toString();
      const client = fakeClient(10_000n, [
        transfer(sipa, `0x${'ab'.repeat(32)}`, 0, 2_800n),
        transfer(sipa, `0x${'cd'.repeat(32)}`, 1, 2_801n),
      ]);

      await new SipaTransferWatcher({
        publicClient: client,
        store,
        token: TOKEN,
        chainId: 1n,
        networkName: 'anvil',
      }).runOnce();

      const sweeps = await store.listPendingSipaSweeps();
      expect(sweeps).toHaveLength(1);
      expect(sweeps[0].block).toBe(2_801n);
      expect(client.getContractEvents).toHaveBeenCalledWith(
        expect.objectContaining({ fromBlock: 2_801n, toBlock: 10_000n }),
      );
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-transfer-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'));
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
