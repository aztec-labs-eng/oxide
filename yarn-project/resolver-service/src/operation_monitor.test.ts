import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';

import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import type { MonitoredOperation } from '@oxide/watcher-lib/sqlite_operation_store.js';

import { describe, expect, it } from '@jest/globals';

import {
  type L1Reader,
  type L2Reader,
  type MonitoredDeployment,
  OperationMonitor,
  type OperationStore,
} from './operation_monitor.js';
import type { ResolverTelemetry } from './resolver_telemetry.js';

const TX_A = `0x${'0a'.repeat(32)}`;
const TX_B = `0x${'0b'.repeat(32)}`;
const TOKEN = EthAddress.fromString('0x00000000000000000000000000000000000000d1');
const FACTORY = EthAddress.fromString('0x00000000000000000000000000000000000000f5');
const ESCROW = EthAddress.fromString('0x00000000000000000000000000000000000000e5');
const PORTAL = '0x0000000000000000000000000000000000000002';
const DEPLOYMENT: MonitoredDeployment = {
  portal: PORTAL,
  l2Broadcaster: `0x${'0b'.repeat(32)}`,
  l2Token: `0x${'0c'.repeat(32)}`,
  rollupVersion: 1n,
  chainId: 1n,
  swapEscrowFactory: FACTORY.toString(),
};

function operation(condition: L1OperationCondition, target = EthAddress.fromString(PORTAL)): BroadcastL1Operation {
  return { target, payoutToken: TOKEN, calldata: Buffer.from('00', 'hex'), condition };
}

const WITHDRAWAL = operation(L1OperationCondition.messageInOutbox());
const SWAP = operation(L1OperationCondition.balance(TOKEN, ESCROW), FACTORY);
const SWEEP = operation(L1OperationCondition.immediate());

class MemoryStore implements OperationStore {
  readonly cursors = new Map<string, number>();
  readonly rows = new Map<string, MonitoredOperation & { settledAt?: number }>();

  getCursor(broadcaster: string) {
    return Promise.resolve(this.cursors.get(broadcaster));
  }
  setCursor(broadcaster: string, blockNumber: number) {
    this.cursors.set(broadcaster, blockNumber);
    return Promise.resolve();
  }
  insert(operations: MonitoredOperation[]) {
    for (const op of operations) {
      if (!this.rows.has(op.operationId)) {
        this.rows.set(op.operationId, op);
      }
    }
    return Promise.resolve();
  }
  listOpen() {
    return Promise.resolve([...this.rows.values()].filter(row => row.settledAt === undefined));
  }
  markSettled(operationId: string, settledAt: number) {
    this.rows.get(operationId)!.settledAt = settledAt;
    return Promise.resolve();
  }
  pruneSettledBefore() {
    return Promise.resolve(0);
  }
}

function harness(options: {
  txs?: string[];
  operations?: Record<string, BroadcastL1Operation[] | undefined>;
  hashes?: string[];
  consumed?: boolean;
  swapSettled?: boolean;
  settleError?: boolean;
  head?: number;
  proven?: number;
}) {
  const store = new MemoryStore();
  const scans: Array<[number, number]> = [];
  let now = 1_000;
  const reported: Array<Record<string, { count: number; oldestAgeSeconds: number }>> = [];
  const l2: L2Reader = {
    head: () => Promise.resolve(options.head ?? 50),
    provenBlock: () => Promise.resolve(options.proven ?? 40),
    broadcastTxs: (_broadcaster, from, to) => {
      scans.push([from, to]);
      return Promise.resolve(scans.length === 1 ? (options.txs ?? []) : []);
    },
    operations: txHash => Promise.resolve(options.operations?.[txHash]),
    withdrawalMessageHashes: () => Promise.resolve(options.hashes ?? ['0xmessage']),
  };
  const l1: L1Reader = {
    headBlock: () => Promise.resolve(900),
    finalizedBlock: () => Promise.resolve(880),
    withdrawalConsumed: () =>
      options.settleError ? Promise.reject(new Error('rpc down')) : Promise.resolve(options.consumed ?? false),
    swapSettled: () => Promise.resolve(options.swapSettled ?? false),
  };
  const telemetry = {
    openL1Operations: (byKind: Record<string, { count: number; oldestAgeSeconds: number }>) => reported.push(byKind),
    operationMonitorRan: () => {},
  } as unknown as ResolverTelemetry;
  const monitor = new OperationMonitor({
    store,
    readDeployments: () => Promise.resolve([DEPLOYMENT]),
    l2,
    l1,
    nowSeconds: () => now,
    telemetry,
    log: createLogger('test:operation-monitor'),
  });
  return { monitor, store, scans, reported, advance: (seconds: number) => (now += seconds) };
}

describe('OperationMonitor', () => {
  it('records withdrawals and swaps, ignores other operations, and reports what is open', async () => {
    const { monitor, store, reported, advance } = harness({
      txs: [TX_A],
      operations: { [TX_A]: [WITHDRAWAL, SWAP, SWEEP] },
    });

    await monitor.runOnce();
    advance(600);
    await monitor.runOnce();

    const rows = [...store.rows.values()];
    expect(rows.map(row => row.kind).sort()).toEqual(['swap', 'withdrawal']);
    expect(rows.find(row => row.kind === 'withdrawal')).toMatchObject({
      messageHash: '0xmessage',
      firstSeenBlock: 900,
      portal: PORTAL,
    });
    expect(rows.find(row => row.kind === 'swap')).toMatchObject({
      escrow: ESCROW.toString(),
      factory: FACTORY.toString(),
    });
    expect(reported.at(-1)).toEqual({
      withdrawal: { count: 1, oldestAgeSeconds: 600 },
      swap: { count: 1, oldestAgeSeconds: 600 },
      unverified: { count: 0, oldestAgeSeconds: 0 },
    });
  });

  it('settles a withdrawal when the Outbox consumed its message, and a swap when its escrow settled', async () => {
    const { monitor, store, reported } = harness({
      txs: [TX_A],
      operations: { [TX_A]: [WITHDRAWAL, SWAP] },
      consumed: true,
      swapSettled: true,
    });

    await monitor.runOnce();

    expect(await store.listOpen()).toEqual([]);
    expect(reported.at(-1)?.withdrawal.count).toBe(0);
  });

  it('records a tx the node no longer holds as unverified, and expires it after a day', async () => {
    const { monitor, store, reported, advance } = harness({ txs: [TX_B], operations: {} });

    await monitor.runOnce();
    expect(reported.at(-1)?.unverified.count).toBe(1);

    advance(24 * 60 * 60 + 1);
    await monitor.runOnce();
    expect(await store.listOpen()).toEqual([]);
  });

  it('marks a withdrawal unverified when its message hash is ambiguous', async () => {
    const { monitor, store } = harness({
      txs: [TX_A],
      operations: { [TX_A]: [WITHDRAWAL] },
      hashes: ['0x1', '0x2'],
    });

    await monitor.runOnce();

    expect([...store.rows.values()].map(row => row.kind)).toEqual(['unverified']);
  });

  it('starts at the proven block, then scans at most 500 blocks per cycle', async () => {
    const { monitor, store, scans } = harness({ head: 2_000, proven: 1_000 });

    await monitor.runOnce();
    await monitor.runOnce();

    expect(scans).toEqual([
      [1_001, 1_500],
      [1_501, 2_000],
    ]);
    expect(store.cursors.get(DEPLOYMENT.l2Broadcaster)).toBe(2_000);
  });

  it('keeps an operation open when a settlement check fails', async () => {
    const { monitor, store } = harness({
      txs: [TX_A],
      operations: { [TX_A]: [WITHDRAWAL] },
      settleError: true,
    });

    await expect(monitor.runOnce()).resolves.toBeUndefined();
    expect(await store.listOpen()).toHaveLength(1);
  });
});
