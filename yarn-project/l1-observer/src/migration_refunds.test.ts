import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';

import { describe, expect, it } from '@jest/globals';
import { type Hex, type PublicClient, encodeFunctionData, parseAbi } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import {
  type MigrationRefundState,
  type MigrationRefundStore,
  REFUND_FLOWS,
  emptyMigrationRefundState,
} from './migration_refund_store.js';
import { updateMigrationRefunds } from './migration_refunds.js';
import { PORTAL, entry, manifestOf } from './test_helpers.js';

const FINALIZED = 25_000n;
const L1_START = 100n;
const L1_TO_L2_NEXT = 10n;
const ZERO_NULLIFIER = `0x${'00'.repeat(32)}` as Hex;
const EXECUTOR_ABI = parseAbi(['function execute(address target, bytes data)']);
const REFUNDS = Object.fromEntries(REFUND_FLOWS.map((flow, index) => [flow, [3, 1, 1][index]]));
const PORTAL_2 = '0x0000000000000000000000000000000000000201';

describe('updateMigrationRefunds', () => {
  it('opens no row for a portal that is not frozen', async () => {
    const store = memoryStore();

    const { value, failures } = await run({ store, client: fakeClient({ frozen: false, logs: [] }) });

    expect(failures).toEqual([]);
    expect(value).toEqual([]);
    expect(store.state.portals).toEqual({});
  });

  it('counts unprocessed deposits and refunded items once the L1 scan catches up', async () => {
    const store = memoryStore();

    const { value, failures } = await run({ store, client: fakeClient() });

    expect(failures).toEqual([]);
    expect(value).toEqual([{ label: 'v1', portal: PORTAL, unprocessedDeposits: 1, refunded: REFUNDS }]);
    expect(store.state.portals[PORTAL]).toMatchObject({ l1Cursor: FINALIZED.toString() });
  });

  it('counts a frozen notes refund as one item when its L1 tx has no refundFrozenNotes call', async () => {
    const { value } = await run({ store: memoryStore(), client: fakeClient({ inputs: {} }) });

    expect(value).toMatchObject([{ refunded: { ...REFUNDS, [REFUND_FLOWS[0]]: 1 } }]);
  });

  it('scans each portal into its own row', async () => {
    const nodes = new Map([
      ['v1', fakeNode()],
      ['v2', fakeNode()],
    ]);
    const entries = [entry(), entry({ portal: PORTAL_2, label: 'v2' })];

    const { value, failures } = await run({ store: memoryStore(), client: fakeClient(), nodes, entries });

    expect(failures).toEqual([]);
    expect(value).toMatchObject([
      { label: 'v1', portal: PORTAL, refunded: REFUNDS },
      { label: 'v2', portal: PORTAL_2, refunded: REFUNDS },
    ]);
  });

  it('resumes the L1 scan from the saved cursor after the scan deadline', async () => {
    const store = memoryStore();
    const client = fakeClient();

    const first = await run({ store, client, deadline: stopAfterOnePage() });
    const saved = store.state.portals[PORTAL];
    const second = await run({ store, client });

    expect(first.value).toEqual([]);
    expect(saved).toMatchObject({ l1Cursor: (L1_START + 1_999n).toString(), unprocessed: 0 });
    expect(second.value).toEqual([{ label: 'v1', portal: PORTAL, unprocessedDeposits: 1, refunded: REFUNDS }]);
  });

  it('saves nothing when the check deadline has expired', async () => {
    const store = memoryStore();

    await expect(run({ store, client: fakeClient(), deadline: { expired: true, stopScan: true } })).rejects.toThrow(
      'check deadline passed before save',
    );
    expect(store.state.portals).toEqual({});
  });
});

function stopAfterOnePage() {
  let checks = 0;
  return {
    expired: false,
    get stopScan() {
      return checks++ > 0;
    },
  };
}

function run(args: {
  store: MigrationRefundStore;
  client: PublicClient;
  nodes?: Map<string, ObserverNode>;
  entries?: Record<string, unknown>[];
  deadline?: { expired: boolean; stopScan: boolean };
}) {
  const nodes = args.nodes ?? new Map([['v1', fakeNode()]]);
  return updateMigrationRefunds({ ...args, manifest: manifestOf(args.entries ?? [entry()]), nodes });
}

function fakeNode(): ObserverNode {
  return {
    getCheckpoint: () => Promise.resolve({ startBlock: 49, blockCount: 2 }),
    getBlockData: () =>
      Promise.resolve({ header: { state: { l1ToL2MessageTree: { nextAvailableLeafIndex: Number(L1_TO_L2_NEXT) } } } }),
    getL1Constants: () => Promise.resolve({ l1StartBlock: L1_START }),
  } as unknown as ObserverNode;
}

function portalLogs() {
  const nullifier = (byte: string) => `0x${byte.repeat(32)}` as Hex;
  const refund = (flow: number, byte: string, block: bigint) => ({
    eventName: 'WithdrawalOrRefund',
    args: { flow, nullifier: nullifier(byte) },
    blockNumber: block,
    transactionHash: nullifier(byte),
  });
  const deposit = (index: bigint, block: bigint) => ({ eventName: 'Deposit', args: { index }, blockNumber: block });
  const notes = [nullifier('a1'), nullifier('a2'), nullifier('a3'), ZERO_NULLIFIER];
  return {
    logs: [
      deposit(3n, 200n),
      deposit(9n, 15_000n),
      deposit(L1_TO_L2_NEXT, 15_001n),
      refund(0, '0a', 15_002n),
      refund(1, 'a1', 24_000n),
      refund(2, 'b2', 24_001n),
      refund(3, 'c3', 24_002n),
    ],
    inputs: { [nullifier('a1')]: wrappedRefund(notes) },
  };
}

function wrappedRefund(nullifiers: Hex[]): Hex {
  const refund = encodeFunctionData({
    abi: OxidePortalAbi,
    functionName: 'refundFrozenNotes',
    args: [
      {
        executor: PORTAL,
        userPayload: '0x',
        relayerPayload: '0x',
        amount: 1n,
        nullifiers,
        proof: '0x',
        teeSignature: '0x',
      },
    ],
  });
  return encodeFunctionData({ abi: EXECUTOR_ABI, functionName: 'execute', args: [PORTAL, refund] });
}

function fakeClient(
  options: { frozen?: boolean; logs?: ReturnType<typeof portalLogs>['logs']; inputs?: Record<Hex, Hex> } = {},
): PublicClient {
  const { logs, inputs } = { ...portalLogs(), ...options };
  return {
    getBlock: () => Promise.resolve({ number: FINALIZED }),
    readContract: ({ functionName }: { functionName: string }) =>
      Promise.resolve(functionName === '$frozen' ? (options.frozen ?? true) : 7n),
    getLogs: ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
      Promise.resolve(logs.filter(log => log.blockNumber >= fromBlock && log.blockNumber <= toBlock)),
    getTransaction: ({ hash }: { hash: Hex }) => Promise.resolve({ input: inputs[hash] ?? '0x' }),
  } as unknown as PublicClient;
}

function memoryStore(): MigrationRefundStore & { state: MigrationRefundState } {
  const store = {
    state: emptyMigrationRefundState(),
    load: () => Promise.resolve(structuredClone(store.state)),
    save: (state: MigrationRefundState) => {
      store.state = structuredClone(state);
      return Promise.resolve();
    },
  };
  return store;
}
