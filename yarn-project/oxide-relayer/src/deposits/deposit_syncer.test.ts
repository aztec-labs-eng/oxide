import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Buffer32 } from '@aztec/foundation/buffer';

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import { type KnownSIPA, LogCursorSources, type StateStore } from '../state/types.js';
import { DepositSyncer } from './deposit_syncer.js';

const SIPA = EthAddress.random();
const OTHER = EthAddress.random();
const TOKEN = EthAddress.random();

const KNOWN_SIPA: KnownSIPA = {
  registry: EthAddress.random(),
  sipaBroadcaster: AztecAddress.fromStringUnsafe(`0x${'22'.repeat(32)}`),
  l2LogId: '5:0xtx:0',
  recipientCommitment: Buffer32.fromString(`0x${'ab'.repeat(32)}`),
  recoveryAddress: EthAddress.random(),
  rollupVersion: 4n,
  depositPool: EthAddress.random(),
  depositFeeStore: EthAddress.random(),
  resweepable: true,
  sipa: SIPA,
};

function transfer(to: string, txHash: string, logIndex: number, blockNumber: bigint) {
  return { args: { to }, transactionHash: txHash, logIndex, blockNumber };
}

function fakeClient(head: bigint, canned: ReturnType<typeof transfer>[], balances: Record<string, bigint> = {}) {
  return {
    getBlockNumber: jest.fn(() => Promise.resolve(head)),
    readContract: jest.fn(({ args }: { args: [string] }) => Promise.resolve(balances[args[0].toLowerCase()] ?? 0n)),
    getContractEvents: jest.fn(
      ({ args, fromBlock, toBlock }: { args?: { to: string[] }; fromBlock: bigint; toBlock: bigint }) => {
        const wanted = args ? new Set(args.to.map(a => a.toLowerCase())) : undefined;
        return Promise.resolve(
          canned.filter(
            l =>
              (!wanted || wanted.has(l.args.to.toLowerCase())) &&
              l.blockNumber >= fromBlock &&
              l.blockNumber <= toBlock,
          ),
        );
      },
    ),
  } as any;
}

describe('DepositSyncer', () => {
  it('advances the discovery cursor to head when no SIPAs are known', async () => {
    await withStore(async store => {
      const syncer = new DepositSyncer({
        publicClient: fakeClient(10_000n, []),
        store,
        token: TOKEN,
        chainId: 1n,
        networkName: 'anvil',
      });

      await syncer.runOnce();

      const cursor = await store.getL1Cursor({
        source: LogCursorSources.l1TransferDiscovery,
        networkName: 'anvil',
        address: TOKEN,
      });
      expect(cursor?.blockNumber).toBe(10_000n);
    });
  });

  it('bootstraps a new SIPA with nonzero balance without historical transfer scanning', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      const normalizedSIPA = SIPA.toString();
      const client = fakeClient(10n, [], { [normalizedSIPA.toLowerCase()]: 42n });
      const syncer = new DepositSyncer({
        publicClient: client,
        store,
        token: TOKEN,
        chainId: 1n,
        networkName: 'anvil',
      });

      await syncer.runOnce();

      const sweeps = await store.listPendingSIPASweeps();
      expect(sweeps).toHaveLength(1);
      expect(sweeps[0]).toMatchObject({
        sipa: SIPA,
        token: TOKEN,
      });
      await expect(store.listSIPASweepTriggers({ sipa: SIPA, token: TOKEN })).resolves.toMatchObject([
        { source: 'balance', balance: 42n },
      ]);
      expect(client.getContractEvents).not.toHaveBeenCalled();

      const cursor = await store.getL1Cursor({
        source: LogCursorSources.l1TransferDiscovery,
        networkName: 'anvil',
        address: TOKEN,
      });
      expect(cursor?.blockNumber).toBe(10n);
    });
  });

  it('does not enqueue a new SIPA with zero balance', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      const client = fakeClient(10n, []);

      await new DepositSyncer({
        publicClient: client,
        store,
        token: TOKEN,
        chainId: 1n,
        networkName: 'anvil',
      }).runOnce();

      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(0);
      await expect(store.listSIPASweepTriggers()).resolves.toHaveLength(0);
      expect(client.getContractEvents).not.toHaveBeenCalled();
    });
  });

  it('does not bootstrap a blocked SIPA even with a nonzero balance', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.blockSIPA(SIPA, 'non_compliant');
      const client = fakeClient(10n, [], { [SIPA.toString().toLowerCase()]: 42n });

      await new DepositSyncer({
        publicClient: client,
        store,
        token: TOKEN,
        chainId: 1n,
        networkName: 'anvil',
      }).runOnce();

      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(0);
    });
  });

  it('does not watch a retired SIPA even with a nonzero balance', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.retireKnownSIPA(SIPA);
      const client = fakeClient(10n, [], { [SIPA.toString().toLowerCase()]: 42n });

      await new DepositSyncer({
        publicClient: client,
        store,
        token: TOKEN,
        chainId: 1n,
        networkName: 'anvil',
      }).runOnce();

      await expect(store.listPendingSIPASweeps()).resolves.toHaveLength(0);
      expect(client.readContract).not.toHaveBeenCalled();
    });
  });

  it('records forward transfers to known SIPAs only and advances the cursor', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertL1Cursor({
        source: LogCursorSources.l1TransferDiscovery,
        networkName: 'anvil',
        address: TOKEN,
        blockNumber: 10n,
      });

      const sipa = SIPA.toString();
      const client = fakeClient(12n, [
        transfer(sipa, `0x${'ab'.repeat(32)}`, 0, 11n),
        transfer(OTHER.toString(), `0x${'cd'.repeat(32)}`, 1, 12n),
      ]);

      await new DepositSyncer({
        publicClient: client,
        store,
        token: TOKEN,
        chainId: 1n,
        networkName: 'anvil',
      }).runOnce();

      const sweeps = await store.listPendingSIPASweeps();
      expect(sweeps).toHaveLength(1);
      expect(sweeps[0]).toMatchObject({ sipa: SIPA, token: TOKEN });
      await expect(store.listSIPASweepTriggers({ sipa: SIPA, token: TOKEN })).resolves.toMatchObject([
        { source: 'transfer', block: 11n, txHash: `0x${'ab'.repeat(32)}`, logIndex: 0 },
      ]);
      expect(client.getContractEvents).toHaveBeenCalledWith(expect.objectContaining({ fromBlock: 11n, toBlock: 12n }));
      expect(client.getContractEvents.mock.calls[0][0].args).toBeUndefined();

      const cursor = await store.getL1Cursor({
        source: LogCursorSources.l1TransferDiscovery,
        networkName: 'anvil',
        address: TOKEN,
      });
      expect(cursor?.blockNumber).toBe(12n);
    });
  });

  it('wakes a backed-off target on a later forward transfer', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertPendingSIPASweep({ sipa: SIPA, token: TOKEN });
      await store.updatePendingSIPASweepRetry(
        { sipa: SIPA, token: TOKEN },
        { nextCheckAt: new Date('2026-06-16T00:05:00.000Z'), lastReason: 'unprofitable' },
      );
      await store.upsertL1Cursor({
        source: LogCursorSources.l1TransferDiscovery,
        networkName: 'anvil',
        address: TOKEN,
        blockNumber: 10n,
      });

      const sipa = SIPA.toString();
      await new DepositSyncer({
        publicClient: fakeClient(11n, [transfer(sipa, `0x${'ab'.repeat(32)}`, 0, 11n)]),
        store,
        token: TOKEN,
        chainId: 1n,
        networkName: 'anvil',
      }).runOnce();

      await expect(store.getPendingSIPASweep({ sipa: SIPA, token: TOKEN })).resolves.toMatchObject({
        nextCheckAt: undefined,
        lastReason: undefined,
      });
      await expect(store.listSIPASweepTriggers({ sipa: SIPA, token: TOKEN })).resolves.toMatchObject([
        { source: 'transfer', block: 11n, txHash: `0x${'ab'.repeat(32)}`, logIndex: 0 },
      ]);
    });
  });

  it('persists progress after each successful fixed window before surfacing a later scan error', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertL1Cursor({
        source: LogCursorSources.l1TransferDiscovery,
        networkName: 'anvil',
        address: TOKEN,
        blockNumber: 10n,
      });

      const client = {
        getBlockNumber: jest.fn(() => Promise.resolve(12n)),
        readContract: jest.fn(() => Promise.resolve(0n)),
        getContractEvents: jest.fn(({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
          if (fromBlock === 11n && toBlock === 11n) {
            return Promise.resolve([]);
          }
          throw new Error('backend down');
        }),
      } as any;

      await expect(
        new DepositSyncer({
          publicClient: client,
          store,
          token: TOKEN,
          chainId: 1n,
          networkName: 'anvil',
          logWindow: 1n,
        }).runOnce(),
      ).rejects.toThrow('backend down');

      const cursor = await store.getL1Cursor({
        source: LogCursorSources.l1TransferDiscovery,
        networkName: 'anvil',
        address: TOKEN,
      });
      expect(cursor?.blockNumber).toBe(11n);
      expect(client.getContractEvents).toHaveBeenCalledWith(expect.objectContaining({ fromBlock: 11n, toBlock: 11n }));
      expect(client.getContractEvents).toHaveBeenCalledWith(expect.objectContaining({ fromBlock: 12n, toBlock: 12n }));
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-deposit-sync-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
