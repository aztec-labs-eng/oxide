import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockHash } from '@aztec/stdlib/block';
import type { Tx } from '@aztec/stdlib/tx';
import { TxHash } from '@aztec/stdlib/tx';

import { encodeL1OperationCalldata } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import { LogCursorSources, type StateStore } from '../state/types.js';
import { l1OperationEventSelector } from './l1_operation_broadcast.js';
import { L1OperationSyncer } from './l1_operation_syncer.js';

const BROADCASTER = AztecAddress.fromBigIntUnsafe(7n);
const TARGET = EthAddress.random();
const PAYOUT_TOKEN = EthAddress.random();
const CALLDATA = Buffer.from('deadbeef00c0ffee', 'hex');
const TX_HASH = TxHash.random();
const BROADCAST_BLOCK = 5;

async function fakeTx(): Promise<Tx> {
  const selector = await l1OperationEventSelector();
  const { bytesLen, fields } = encodeL1OperationCalldata(CALLDATA);
  const values = [selector.toField(), TARGET.toField(), PAYOUT_TOKEN.toField(), new Fr(bytesLen), ...fields];
  return { publicFunctionCalldata: [{ values }] } as unknown as Tx;
}

function fakeNode(head: number, proven: number, opts: { txAvailable?: boolean } = {}) {
  return {
    getBlockNumber: jest.fn((status?: string) => Promise.resolve(status === 'proven' ? proven : head)),
    getPublicLogsByTags: jest.fn((query: { fromBlock: number; toBlock: number }) => {
      const logs =
        query.fromBlock <= BROADCAST_BLOCK && query.toBlock > BROADCAST_BLOCK
          ? [{ logData: [Fr.random()], txHash: TX_HASH, blockNumber: BROADCAST_BLOCK, blockHash: BlockHash.random() }]
          : [];
      return Promise.resolve([logs]);
    }),
    getTxByHash: jest.fn(() => Promise.resolve(opts.txAvailable === false ? undefined : fakeTx())),
  } as unknown as AztecNode;
}

function buildSyncer(store: StateStore, node: AztecNode): L1OperationSyncer {
  return new L1OperationSyncer({ node, store, sipaBroadcaster: BROADCASTER, networkName: 'rollup-4' });
}

const CURSOR_KEY = {
  source: LogCursorSources.l1OperationBroadcaster,
  networkName: 'rollup-4',
  address: BROADCASTER,
} as const;

describe('L1OperationSyncer', () => {
  it('recovers the operation from the broadcast tx and commits only the proven cursor', async () => {
    await withStore(async store => {
      const discovered = await buildSyncer(store, fakeNode(10, 4)).runOnce();
      expect(discovered).toBe(1);

      const [operation] = await store.listPendingL1Operations();
      expect(operation).toMatchObject({
        sipaBroadcaster: BROADCASTER,
        l2TxHash: TX_HASH.toString(),
        l2BlockNumber: 5n,
        target: TARGET,
        payoutToken: PAYOUT_TOKEN,
        status: 'pending',
        attempts: 0,
      });
      expect(operation.calldata.equals(CALLDATA)).toBe(true);

      await expect(store.getL2Cursor(CURSOR_KEY)).resolves.toMatchObject({ blockNumber: 4n });
    });
  });

  it('re-scans the unproven window without re-fetching known broadcast txs', async () => {
    await withStore(async store => {
      const node = fakeNode(10, 4);
      const syncer = buildSyncer(store, node);
      await expect(syncer.runOnce()).resolves.toBe(1);
      await expect(syncer.runOnce()).resolves.toBe(0);
      expect((node.getTxByHash as jest.Mock).mock.calls).toHaveLength(1);
      await expect(store.listPendingL1Operations()).resolves.toHaveLength(1);
    });
  });

  it('does not resurrect a terminal operation on re-scan', async () => {
    await withStore(async store => {
      const syncer = buildSyncer(store, fakeNode(10, 4));
      await syncer.runOnce();
      const [operation] = await store.listPendingL1Operations();
      await store.setL1OperationStatus(operation.operationId, 'executed');

      await expect(syncer.runOnce()).resolves.toBe(0);
      await expect(store.listPendingL1Operations()).resolves.toHaveLength(0);
      await expect(store.getPendingL1Operation(operation.operationId)).resolves.toMatchObject({ status: 'executed' });
    });
  });

  it('loses the payload gracefully when the node no longer holds the tx', async () => {
    await withStore(async store => {
      const discovered = await buildSyncer(store, fakeNode(10, 4, { txAvailable: false })).runOnce();
      expect(discovered).toBe(0);
      await expect(store.listPendingL1Operations()).resolves.toHaveLength(0);
      await expect(store.getL2Cursor(CURSOR_KEY)).resolves.toMatchObject({ blockNumber: 4n });
    });
  });

  it('bootstraps a fresh cursor at the proven tip instead of scanning history', async () => {
    await withStore(async store => {
      // The broadcast (block 5) is below the proven tip (6): its payload is pruned, so a fresh store skips it.
      const node = fakeNode(10, 6);
      const discovered = await buildSyncer(store, node).runOnce();
      expect(discovered).toBe(0);
      expect((node.getTxByHash as jest.Mock).mock.calls).toHaveLength(0);
      await expect(store.listPendingL1Operations()).resolves.toHaveLength(0);
      await expect(store.getL2Cursor(CURSOR_KEY)).resolves.toMatchObject({ blockNumber: 6n });
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-l1-op-sync-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
