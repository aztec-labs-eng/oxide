import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockHash } from '@aztec/stdlib/block';
import { TxHash } from '@aztec/stdlib/tx';

import { type L1OperationReadiness, encodeL1OperationReadiness } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type Hex, type PublicClient, pad, toEventSelector } from 'viem';

import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import type { PendingL1Operation, StateStore } from '../state/types.js';
import { BalanceWatcher, ProvenWatcher } from './l1_operation_readiness.js';

const BROADCASTER = AztecAddress.fromBigIntUnsafe(7n);
const TOKEN = EthAddress.random();
const OTHER_TOKEN = EthAddress.random();
const SIPA = EthAddress.random();
const FUNDER = EthAddress.random();
const L2_TX = TxHash.random();

const TRANSFER = toEventSelector('Transfer(address,address,uint256)');
const CHAIN_TIP = 4_321n;
const CHAIN_TIP_HASH = `0x${'cd'.repeat(32)}` as Hex;

const BALANCE_READINESS: L1OperationReadiness = { kind: 'balance', token: TOKEN, account: SIPA };

function operation(readiness: L1OperationReadiness, overrides: Partial<PendingL1Operation> = {}): PendingL1Operation {
  const encoded = encodeL1OperationReadiness(readiness);
  return {
    operationId: `0x${encoded.kind.toString(16).padStart(2, '0')}${'ab'.repeat(31)}`,
    sipaBroadcaster: BROADCASTER,
    l2TxHash: L2_TX.toString(),
    l2BlockNumber: 5n,
    target: EthAddress.random(),
    payoutToken: TOKEN,
    calldata: Buffer.from('deadbeef', 'hex'),
    readiness,
    status: 'waiting',
    attempts: 0,
    ...overrides,
  };
}

/** One ERC-20 `Transfer` log as `getContractEvents` returns it. */
function transferLog(token: EthAddress, to: EthAddress, value: bigint, block: bigint, logIndex = 0) {
  return {
    address: token.toString(),
    topics: [TRANSFER, pad(FUNDER.toString() as Hex, { size: 32 }), pad(to.toString() as Hex, { size: 32 })],
    data: pad(`0x${value.toString(16)}` as Hex, { size: 32 }),
    blockNumber: block,
    transactionHash: `0x${block.toString(16).padStart(64, '0')}` as Hex,
    logIndex,
    args: { from: FUNDER.toString(), to: to.toString(), value },
  };
}

interface ClientOpts {
  balance?: bigint;
  transfers?: ReturnType<typeof transferLog>[];
  /** Hash the chain reports for an already-scanned block; differing from the stored one is what a reorg looks like. */
  historicalHash?: Hex;
}

function fakePublicClient(opts: ClientOpts = {}) {
  return {
    readContract: jest.fn(() => Promise.resolve(opts.balance ?? 0n)),
    getBlock: jest.fn((args?: { blockNumber?: bigint }) =>
      Promise.resolve(
        args?.blockNumber === undefined
          ? { number: CHAIN_TIP, hash: CHAIN_TIP_HASH }
          : { number: args.blockNumber, hash: opts.historicalHash ?? CHAIN_TIP_HASH },
      ),
    ),
    getBlockNumber: jest.fn(() => Promise.resolve(CHAIN_TIP)),
    getContractEvents: jest.fn((args: { address: string }) =>
      Promise.resolve((opts.transfers ?? []).filter(log => log.address.toLowerCase() === args.address.toLowerCase())),
    ),
  } as unknown as PublicClient;
}

function balanceWatcher(store: StateStore, opts: ClientOpts = {}, overrides: Record<string, unknown> = {}) {
  return new BalanceWatcher({
    publicClient: fakePublicClient(opts),
    store,
    tokens: [TOKEN],
    networkName: 'sepolia',
    logWindow: 1_000n,
    ...overrides,
  });
}

describe('BalanceWatcher', () => {
  it('only claims the tokens it ingests', async () => {
    await withStore(store => {
      const watcher = balanceWatcher(store);
      expect(watcher.watches(TOKEN)).toBe(true);
      expect(watcher.watches(OTHER_TOKEN)).toBe(false);
      return Promise.resolve();
    });
  });

  it('wakes a waiting operation on a transfer into its account', async () => {
    await withStore(async store => {
      const waiting = operation(BALANCE_READINESS);
      await store.upsertPendingL1Operation(waiting);

      const watcher = balanceWatcher(store, { transfers: [transferLog(TOKEN, SIPA, 1_000n, 10n)] });
      await expect(watcher.runOnce()).resolves.toBe(1);

      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'pending' });
      const [trigger] = await store.listL1OperationBalanceTriggers(waiting.operationId);
      expect(trigger).toMatchObject({ source: 'transfer', block: 10n, logIndex: 0 });
    });
  });

  it('ignores a zero-value transfer, which funds nothing and anyone can forge', async () => {
    await withStore(async store => {
      const waiting = operation(BALANCE_READINESS);
      await store.upsertPendingL1Operation(waiting);

      const watcher = balanceWatcher(store, { transfers: [transferLog(TOKEN, SIPA, 0n, 10n)] });
      await expect(watcher.runOnce()).resolves.toBe(0);
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'waiting' });
    });
  });

  it('ignores a transfer into an account no waiting operation names', async () => {
    await withStore(async store => {
      const waiting = operation(BALANCE_READINESS);
      await store.upsertPendingL1Operation(waiting);

      const watcher = balanceWatcher(store, { transfers: [transferLog(TOKEN, EthAddress.random(), 5n, 10n)] });
      await expect(watcher.runOnce()).resolves.toBe(0);
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'waiting' });
    });
  });

  it('wakes a waiting operation whose revalidation finds a non-zero balance', async () => {
    await withStore(async store => {
      const waiting = operation(BALANCE_READINESS);
      await store.upsertPendingL1Operation(waiting);

      // A zero revalidation interval makes every waiting operation due this poll.
      const watcher = balanceWatcher(store, { balance: 7n }, { fullRevalidationIntervalMs: 0 });
      await expect(watcher.runOnce()).resolves.toBe(1);

      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'pending' });
      const [trigger] = await store.listL1OperationBalanceTriggers(waiting.operationId);
      expect(trigger).toMatchObject({ source: 'balance', balance: 7n });
    });
  });

  it('marks a still-empty account checked so the next poll does not re-read it', async () => {
    await withStore(async store => {
      const waiting = operation(BALANCE_READINESS);
      await store.upsertPendingL1Operation(waiting);

      const client = fakePublicClient();
      const watcher = new BalanceWatcher({
        publicClient: client,
        store,
        tokens: [TOKEN],
        networkName: 'sepolia',
        logWindow: 1_000n,
        fullRevalidationIntervalMs: 60_000,
      });
      await expect(watcher.runOnce()).resolves.toBe(0);
      await expect(watcher.runOnce()).resolves.toBe(0);

      expect((client.readContract as jest.Mock).mock.calls).toHaveLength(1);
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'waiting' });
    });
  });

  it('returns an operation to waiting when a reorg takes away the transfer that woke it', async () => {
    await withStore(async store => {
      const waiting = operation(BALANCE_READINESS);
      await store.upsertPendingL1Operation(waiting);
      await balanceWatcher(store, { transfers: [transferLog(TOKEN, SIPA, 1_000n, 4_320n)] }).runOnce();
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'pending' });

      // The chain now reports a different hash for the scanned block: a reorg, and the transfer is not in the
      // rescanned range any more.
      await balanceWatcher(store, { historicalHash: `0x${'ef'.repeat(32)}` }).runOnce();

      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({
        status: 'waiting',
        attempts: 0,
      });
      await expect(store.listL1OperationBalanceTriggers(waiting.operationId)).resolves.toHaveLength(0);
    });
  });
});

function fakeNode(receipt: { blockNumber: number; blockHash?: BlockHash } | undefined): AztecNode {
  return { getTxReceipt: jest.fn(() => Promise.resolve(receipt)) } as unknown as AztecNode;
}

describe('ProvenWatcher', () => {
  const PROVEN: L1OperationReadiness = { kind: 'broadcastBlockProven' };

  it('leaves an operation waiting while its block is above the proven tip', async () => {
    await withStore(async store => {
      const waiting = operation(PROVEN);
      await store.upsertPendingL1Operation(waiting);

      const node = fakeNode({ blockNumber: 5 });
      await expect(new ProvenWatcher({ node, store }).runOnce(4)).resolves.toBe(0);
      expect((node.getTxReceipt as jest.Mock).mock.calls).toHaveLength(0);
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'waiting' });
    });
  });

  it('wakes an operation whose broadcast block is proven and still canonical', async () => {
    await withStore(async store => {
      const waiting = operation(PROVEN);
      await store.upsertPendingL1Operation(waiting);

      await expect(new ProvenWatcher({ node: fakeNode({ blockNumber: 5 }), store }).runOnce(6)).resolves.toBe(1);
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'pending' });
    });
  });

  it('re-anchors and keeps waiting when the broadcast landed in another block', async () => {
    await withStore(async store => {
      const waiting = operation(PROVEN);
      await store.upsertPendingL1Operation(waiting);

      const node = fakeNode({ blockNumber: 9, blockHash: BlockHash.random() });
      await expect(new ProvenWatcher({ node, store }).runOnce(6)).resolves.toBe(0);

      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({
        status: 'waiting',
        l2BlockNumber: 9n,
      });
    });
  });

  it('drops an operation whose broadcast was pruned and never re-included', async () => {
    await withStore(async store => {
      const waiting = operation(PROVEN);
      await store.upsertPendingL1Operation(waiting);

      await expect(new ProvenWatcher({ node: fakeNode(undefined), store }).runOnce(6)).resolves.toBe(0);
      await expect(store.getPendingL1Operation(waiting.operationId)).resolves.toMatchObject({ status: 'dropped' });
    });
  });

  it('reads one receipt for a broadcast tx however many operations it carried', async () => {
    await withStore(async store => {
      await store.upsertPendingL1Operation(operation(PROVEN, { operationId: `0x${'11'.repeat(32)}` }));
      await store.upsertPendingL1Operation(operation(PROVEN, { operationId: `0x${'22'.repeat(32)}` }));

      const node = fakeNode({ blockNumber: 5 });
      await expect(new ProvenWatcher({ node, store }).runOnce(6)).resolves.toBe(2);
      expect((node.getTxReceipt as jest.Mock).mock.calls).toHaveLength(1);
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-l1-op-readiness-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
