import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeNoteHashNonce, computeUniqueNoteHash } from '@aztec-labs/stdlib/hash';
import { LogCursor, type LogResult, type PrivateLogsQuery } from '@aztec-labs/stdlib/logs';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';
import { computeSiloedDaTag } from '@oxide/oxide-lib/da_extractors.js';
import { TEE_NOTES_DA_TAG, TEE_REQUIRED_NULLIFIERS_DA_TAG } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { describe, expect, it } from '@jest/globals';
import { type Hex, type PublicClient, encodeFunctionData, parseAbi } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import { type FrozenItemState, type FrozenItemStore, REFUND_FLOWS, emptyFrozenItemState } from './frozen_item_store.js';
import { updateFrozenItems } from './frozen_items.js';
import { L2_TOKEN, PORTAL, entry, manifestOf } from './test_helpers.js';

const FINALIZED = 25_000n;
const L1_START = 100n;
const FROZEN_TIP = 50;
const L1_TO_L2_NEXT = 10n;
const EXECUTOR_ABI = parseAbi(['function execute(address target, bytes data)']);
const REFUNDS = Object.fromEntries(REFUND_FLOWS.map((flow, index) => [flow, [3, 1, 1][index]]));
const PORTAL_2 = '0x0000000000000000000000000000000000000201';

describe('updateFrozenItems', () => {
  it('opens no row for a portal that is not frozen', async () => {
    const store = memoryStore();

    const { value, failures } = await run({ store, client: fakeClient({ frozen: false, logs: [] }) });

    expect(failures).toEqual([]);
    expect(value).toEqual([]);
    expect(store.state.portals).toEqual({});
  });

  it('counts the frozen items and refunds once the L1 and L2 scans finish', async () => {
    const store = memoryStore();

    const { value, failures } = await run({ store, node: fakeNode(await teeLogs()), client: fakeClient() });

    expect(failures).toEqual([]);
    expect(value).toEqual([
      { label: 'v1', portal: PORTAL, frozenItems: 2 + 2 - 1, unprocessedDeposits: 1, refunded: REFUNDS },
    ]);
    expect(store.state.portals[PORTAL]).toMatchObject({ l1Cursor: FINALIZED.toString(), frozenTipBlock: FROZEN_TIP });
  });

  it('counts a repeated entry of one tx once', async () => {
    const logs = await teeLogs();
    const repeated = logs.map(log => ({ ...log, logIndexWithinTx: 1, txIndexWithinBlock: 0 }) as LogResult);

    const { value } = await run({ store: memoryStore(), node: fakeNode([...logs, ...repeated]), client: fakeClient() });

    expect(value).toMatchObject([{ frozenItems: 2 + 2 - 1 }]);
  });

  it('counts a frozen notes refund as one item when its L1 tx has no refundFrozenNotes call', async () => {
    const { value } = await run({ store: memoryStore(), node: fakeNode([]), client: fakeClient({ inputs: {} }) });

    expect(value).toMatchObject([{ refunded: { ...REFUNDS, [REFUND_FLOWS[0]]: 1 } }]);
  });

  it('scans each portal into its own row', async () => {
    const nodes = new Map([
      ['v1', fakeNode(await teeLogs())],
      ['v2', fakeNode([])],
    ]);
    const entries = [entry(), entry({ portal: PORTAL_2, label: 'v2' })];

    const { value, failures } = await run({ store: memoryStore(), client: fakeClient(), nodes, entries });

    expect(failures).toEqual([]);
    expect(value).toMatchObject([
      { label: 'v1', portal: PORTAL, frozenItems: 2 + 2 - 1 },
      { label: 'v2', portal: PORTAL_2, frozenItems: 2 },
    ]);
  });

  it('resumes both scans from the saved cursors after the scan deadline', async () => {
    const store = memoryStore();
    const node = fakeNode([...(await teeLogs()), ...(await fillerLogs(25))]);
    const client = fakeClient();

    const first = await run({ store, node, client, deadline: stopAfterOnePage() });
    const saved = store.state.portals[PORTAL];
    const second = await run({ store, node, client });

    expect(first.value).toEqual([]);
    expect(saved).toMatchObject({ l1Cursor: (L1_START - 1n).toString(), teeNotes: { count: 2 + 19, done: false } });
    expect((node.queries[1].tags[0] as { afterLog: LogCursor }).afterLog.blockNumber).toBe(20 + 18);
    expect(second.value).toEqual([
      { label: 'v1', portal: PORTAL, frozenItems: 2 + 25 + 2 - 1, unprocessedDeposits: 1, refunded: REFUNDS },
    ]);
    expect(node.queries.map(query => query.tags.length)).toEqual([2, 1]);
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
  store: FrozenItemStore;
  client: PublicClient;
  node?: ObserverNode;
  nodes?: Map<string, ObserverNode>;
  entries?: Record<string, unknown>[];
  deadline?: { expired: boolean; stopScan: boolean };
}) {
  const nodes = args.nodes ?? new Map([['v1', args.node ?? ({} as ObserverNode)]]);
  return updateFrozenItems({ ...args, manifest: manifestOf(args.entries ?? [entry()]), nodes });
}

async function teeLogs(): Promise<LogResult[]> {
  const nullifiers = [new Fr(900n), new Fr(901n), new Fr(902n)];
  const siloed = [new Fr(11n), new Fr(12n)];
  const noteHashes = await Promise.all(
    siloed.map(async (note, index) => computeUniqueNoteHash(await computeNoteHashNonce(nullifiers[0], index), note)),
  );
  const effects = { block: 10, noteHashes, nullifiers };
  return [
    logOf(await teeTag(TEE_NOTES_DA_TAG), [...siloed, siloed[0], new Fr(13n)], effects),
    logOf(await teeTag(TEE_REQUIRED_NULLIFIERS_DA_TAG), [nullifiers[0], nullifiers[1], nullifiers[1]], effects),
  ];
}

async function fillerLogs(count: number): Promise<LogResult[]> {
  const tag = await teeTag(TEE_NOTES_DA_TAG);
  return Promise.all(
    Array.from({ length: count }, async (_, index) => {
      const nullifiers = [new Fr(BigInt(1_000 + index))];
      const note = new Fr(BigInt(2_000 + index));
      const noteHashes = [await computeUniqueNoteHash(await computeNoteHashNonce(nullifiers[0], 0), note)];
      return logOf(tag, [note], { block: 20 + index, noteHashes, nullifiers });
    }),
  );
}

function teeTag(daTag: bigint): Promise<Fr> {
  return computeSiloedDaTag(AztecAddress.fromStringUnsafe(L2_TOKEN), daTag);
}

function logOf(tag: Fr, payload: Fr[], tx: { block: number; noteHashes: Fr[]; nullifiers: Fr[] }): LogResult {
  return {
    logData: [tag, ...payload],
    blockNumber: tx.block,
    txHash: new TxHash(new Fr(tx.block)),
    txIndexWithinBlock: 0,
    logIndexWithinTx: 0,
    noteHashes: tx.noteHashes,
    nullifiers: tx.nullifiers,
  } as unknown as LogResult;
}

function fakeNode(logs: LogResult[]) {
  const queries: PrivateLogsQuery[] = [];
  const key = (at: Pick<LogCursor, 'blockNumber' | 'txIndexWithinBlock' | 'logIndexWithinTx'>) =>
    (at.blockNumber * 1_000 + at.txIndexWithinBlock) * 1_000 + at.logIndexWithinTx;
  const after = (entry: LogResult, cursor?: LogCursor) => cursor === undefined || key(entry) > key(cursor);
  const node = {
    queries,
    getCheckpoint: () => Promise.resolve({ startBlock: FROZEN_TIP - 1, blockCount: 2 }),
    getBlockData: () => Promise.resolve({ header: { state: { l1ToL2MessageTree: { nextAvailableLeafIndex: 10 } } } }),
    getL1Constants: () => Promise.resolve({ l1StartBlock: L1_START }),
    getPrivateLogsByTags: (query: PrivateLogsQuery) => {
      queries.push(query);
      return Promise.resolve(
        query.tags.map(tagQuery => {
          const { tag, afterLog } = tagQuery as { tag: { value: Fr }; afterLog?: LogCursor };
          return logs.filter(entry => entry.logData[0].equals(tag.value) && after(entry, afterLog)).slice(0, 20);
        }),
      );
    },
  };
  return node as unknown as ObserverNode & { queries: PrivateLogsQuery[] };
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
    inputs: { [nullifier('a1')]: wrappedRefund([nullifier('a1'), nullifier('a2'), nullifier('a3')]) },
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

function memoryStore(): FrozenItemStore & { state: FrozenItemState } {
  const store = {
    state: emptyFrozenItemState(),
    load: () => Promise.resolve(structuredClone(store.state)),
    save: (state: FrozenItemState) => {
      store.state = structuredClone(state);
      return Promise.resolve();
    },
  };
  return store;
}
