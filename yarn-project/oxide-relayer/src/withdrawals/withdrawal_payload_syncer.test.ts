import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockHash } from '@aztec/stdlib/block';
import type { Tx } from '@aztec/stdlib/tx';
import { TxHash } from '@aztec/stdlib/tx';

import { encodeWithdrawalPayload } from '@oxide/oxide-lib/withdrawal_payload.js';

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import { LogCursorSources, type StateStore } from '../state/types.js';
import { withdrawalPayloadEventSelector } from './withdrawal_payload_broadcast.js';
import { WithdrawalPayloadSyncer } from './withdrawal_payload_syncer.js';

const BROADCASTER = AztecAddress.fromBigIntUnsafe(7n);
const CONTENT_HASH = Fr.random();
const PAYLOAD = Buffer.from('withdrawal user payload', 'utf8');
const BROADCAST_BLOCK = 5;

interface Broadcast {
  txHash: TxHash;
  blockNumber: number;
  tx?: Tx;
}

async function payloadTx(payload = PAYLOAD, contentHash = CONTENT_HASH): Promise<Tx> {
  const selector = await withdrawalPayloadEventSelector();
  const encoded = encodeWithdrawalPayload(payload);
  return {
    publicFunctionCalldata: [
      {
        values: [
          selector.toField(),
          contentHash,
          new Fr(encoded.payloadType),
          new Fr(encoded.bytesLen),
          ...encoded.fields,
        ],
      },
    ],
  } as unknown as Tx;
}

function malformedTx(): Tx {
  return { publicFunctionCalldata: [{ values: [Fr.random()] }] } as unknown as Tx;
}

function fakeNode(broadcasts: Broadcast[], head = 10, proven = 4): AztecNode {
  return {
    getBlockNumber: jest.fn((status?: string) => Promise.resolve(status === 'proven' ? proven : head)),
    getPublicLogsByTags: jest.fn((query: { fromBlock: number; toBlock: number }) => {
      const logs = broadcasts
        .filter(broadcast => query.fromBlock <= broadcast.blockNumber && query.toBlock > broadcast.blockNumber)
        .map(broadcast => ({
          logData: [Fr.random(), Fr.random(), new Fr(1)],
          txHash: broadcast.txHash,
          blockNumber: broadcast.blockNumber,
          blockHash: BlockHash.random(),
        }));
      return Promise.resolve([logs]);
    }),
    getTxByHash: jest.fn((txHash: TxHash) => Promise.resolve(broadcasts.find(b => b.txHash.equals(txHash))?.tx)),
  } as unknown as AztecNode;
}

function buildSyncer(store: StateStore, node: AztecNode): WithdrawalPayloadSyncer {
  return new WithdrawalPayloadSyncer({ node, store, sipaBroadcaster: BROADCASTER, networkName: 'rollup-4' });
}

const CURSOR_KEY = {
  source: LogCursorSources.withdrawalPayloadBroadcaster,
  networkName: 'rollup-4',
  address: BROADCASTER,
} as const;

describe('WithdrawalPayloadSyncer', () => {
  it('stores exact payload bytes before finalization and commits only the proven cursor', async () => {
    await withStore(async store => {
      const txHash = TxHash.random();
      const node = fakeNode([{ txHash, blockNumber: BROADCAST_BLOCK, tx: await payloadTx() }]);
      const discovered = await buildSyncer(store, node).runOnce();

      expect(discovered).toBe(1);
      const payloadHash = encodeWithdrawalPayload(PAYLOAD).userPayloadHash;
      const stored = await store.getWithdrawalPayload(CONTENT_HASH, payloadHash);
      expect(stored?.payload.equals(PAYLOAD)).toBe(true);
      expect(stored).toMatchObject({
        source: 'broadcast',
        sipaBroadcaster: BROADCASTER,
        sourceTxHash: txHash.toString(),
        sourceBlockNumber: 5n,
      });
      await expect(store.getL2Cursor(CURSOR_KEY)).resolves.toMatchObject({ blockNumber: 4n });
    });
  });

  it('does not store a missing or corrupt payload', async () => {
    await withStore(async store => {
      const missing = { txHash: TxHash.random(), blockNumber: BROADCAST_BLOCK };
      const corrupt = { txHash: TxHash.random(), blockNumber: 6, tx: malformedTx() };
      const syncer = buildSyncer(store, fakeNode([missing, corrupt]));

      await expect(syncer.runOnce()).resolves.toBe(0);
      await expect(store.listWithdrawalPayloads(CONTENT_HASH)).resolves.toEqual([]);
    });
  });

  it('collapses duplicate broadcasts and stores a later valid candidate', async () => {
    await withStore(async store => {
      const duplicate = TxHash.random();
      const later = TxHash.random();
      const broadcasts: Broadcast[] = [
        { txHash: duplicate, blockNumber: BROADCAST_BLOCK, tx: await payloadTx() },
        { txHash: TxHash.random(), blockNumber: 6, tx: malformedTx() },
      ];
      const node = fakeNode(broadcasts);
      const syncer = buildSyncer(store, node);
      await expect(syncer.runOnce()).resolves.toBe(1);
      await expect(syncer.runOnce()).resolves.toBe(0);

      broadcasts.push({
        txHash: later,
        blockNumber: 7,
        tx: await payloadTx(Buffer.from('later payload'), CONTENT_HASH),
      });
      await expect(syncer.runOnce()).resolves.toBe(1);
      expect(await store.listWithdrawalPayloads(CONTENT_HASH)).toHaveLength(2);
    });
  });

  it('accepts a valid later supply after an earlier malformed broadcast', async () => {
    await withStore(async store => {
      const broadcasts: Broadcast[] = [{ txHash: TxHash.random(), blockNumber: BROADCAST_BLOCK, tx: malformedTx() }];
      const syncer = buildSyncer(store, fakeNode(broadcasts));
      await expect(syncer.runOnce()).resolves.toBe(0);

      broadcasts.push({ txHash: TxHash.random(), blockNumber: 6, tx: await payloadTx() });
      await expect(syncer.runOnce()).resolves.toBe(1);
      expect(await store.listWithdrawalPayloads(CONTENT_HASH)).toHaveLength(1);
    });
  });

  it('keeps a stored candidate across restart and an unproven reorg re-scan', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-withdrawal-payload-'));
    const dbPath = path.join(dir, 'state.sqlite3');
    const txHash = TxHash.random();
    const broadcasts: Broadcast[] = [{ txHash, blockNumber: BROADCAST_BLOCK, tx: await payloadTx() }];
    try {
      const store = await openSqliteStateStore(dbPath, TEST_RELAYER_DEPLOYMENT);
      await expect(buildSyncer(store, fakeNode(broadcasts)).runOnce()).resolves.toBe(1);
      await store.close();

      const reloaded = await openSqliteStateStore(dbPath, TEST_RELAYER_DEPLOYMENT);
      const payloadHash = encodeWithdrawalPayload(PAYLOAD).userPayloadHash;
      expect((await reloaded.getWithdrawalPayload(CONTENT_HASH, payloadHash))?.payload.equals(PAYLOAD)).toBe(true);

      broadcasts.length = 0;
      await expect(buildSyncer(reloaded, fakeNode(broadcasts)).runOnce()).resolves.toBe(0);
      expect((await reloaded.getWithdrawalPayload(CONTENT_HASH, payloadHash))?.payload.equals(PAYLOAD)).toBe(true);
      await reloaded.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-withdrawal-payload-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
