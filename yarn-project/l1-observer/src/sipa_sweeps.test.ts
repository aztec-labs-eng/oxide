import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { buildSipaSweepOperation } from '@oxide/l1-contracts/sipa_sweep_operation.js';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { beforeAll, describe, expect, it } from '@jest/globals';
import type { Address, PublicClient } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import { type DeploymentManifest, parseManifest } from './deployment_manifest.js';
import { type SipaSweepState, type SipaSweepStore, emptySipaSweepState } from './sipa_sweep_store.js';
import { updateSipaSweeps } from './sipa_sweeps.js';

const NOW = 1_700_000_000;
const HEAD = 110;
const PROVEN = 100;
const CONFIG = { stuckAfterSeconds: 3_600, rowTtlSeconds: 1_209_600 };
const TOKEN = '0x5555555555555555555555555555555555555555' as Address;
const SIPA_A = '0x1111111111111111111111111111111111111111' as Address;
const SIPA_B = '0x2222222222222222222222222222222222222222' as Address;
const EXECUTOR = '0x4444444444444444444444444444444444444444' as Address;
const PORTAL_A = '0x00000000000000000000000000000000000000aa' as Address;
const PORTAL_B = '0x00000000000000000000000000000000000000bb' as Address;
const L2_TOKEN = '0x1111111111111111111111111111111111111111111111111111111111111111';

let broadcasterA: AztecAddress;
let broadcasterB: AztecAddress;

beforeAll(async () => {
  broadcasterA = await AztecAddress.random();
  broadcasterB = await AztecAddress.random();
});

type FakeTx = { operations: BroadcastL1Operation[] };
type FakeLog = { txHash: TxHash; blockNumber: number; blockTimestamp: bigint };

describe('updateSipaSweeps', () => {
  it('opens a row for a new sweep broadcast and commits the cursor to the proven tip', async () => {
    const tx = broadcast(105, NOW - 60, [sweepOf(SIPA_A)]);
    const node = fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } });
    const store = memoryStore();

    const { value: stats } = await run({ node, store, balances: { [SIPA_A]: 5n } });

    expect([...stats]).toEqual([['v1', { open: 1, unswept: 0, oldestUnsweptAgeSeconds: 0 }]]);
    expect(store.state.rows).toEqual([
      { label: 'v1', sipa: SIPA_A, token: TOKEN, firstSeen: NOW - 60, l2TxHash: tx.hash },
    ]);
    expect(store.state.cursorByBroadcaster).toEqual({ [broadcasterA.toString()]: PROVEN });
    expect(node.queries).toEqual([{ fromBlock: PROVEN + 1, toBlock: HEAD + 1, contract: broadcasterA.toString() }]);
  });

  it('counts a row older than the threshold as unswept', async () => {
    const tx = broadcast(105, NOW - 4_000, [sweepOf(SIPA_A)]);
    const node = fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } });

    const { value: stats } = await run({ node, store: memoryStore(), balances: { [SIPA_A]: 5n } });

    expect(stats.get('v1')).toEqual({ open: 1, unswept: 1, oldestUnsweptAgeSeconds: 4_000 });
  });

  it('closes a row whose SIPA holds no balance', async () => {
    const store = memoryStore({
      rows: [row(SIPA_A, NOW - 4_000)],
      cursorByBroadcaster: { [broadcasterA.toString()]: PROVEN },
    });

    const { value: stats } = await run({ node: fakeNode({ logs: [], txs: {} }), store, balances: { [SIPA_A]: 0n } });

    expect(stats.get('v1')).toEqual({ open: 0, unswept: 0, oldestUnsweptAgeSeconds: 0 });
    expect(store.state.rows).toEqual([]);
  });

  it('skips a broadcast whose tx the node no longer holds and does not fetch it again', async () => {
    const tx = broadcast(105, NOW - 60, [sweepOf(SIPA_A)]);
    const node = fakeNode({ logs: [tx.log], txs: {} });
    const store = memoryStore();

    await run({ node, store, balances: {} });
    await run({ node, store, balances: {} });

    expect(store.state.rows).toEqual([]);
    expect(node.txReads).toEqual([tx.hash]);
  });

  it('re-scans the unproven window without duplicating rows or tx reads', async () => {
    const tx = broadcast(105, NOW - 60, [sweepOf(SIPA_A)]);
    const node = fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } });
    const store = memoryStore();

    await run({ node, store, balances: { [SIPA_A]: 5n } });
    await run({ node, store, balances: { [SIPA_A]: 5n } });

    expect(store.state.rows).toHaveLength(1);
    expect(node.txReads).toEqual([tx.hash]);
    expect(node.queries.map(query => query.fromBlock)).toEqual([PROVEN + 1, PROVEN + 1]);
  });

  it('forgets processed txs below every cursor', async () => {
    const tx = broadcast(105, NOW - 60, [sweepOf(SIPA_A)]);
    const store = memoryStore({ processedTxs: { '0x01': 90, [tx.hash]: 105 } });

    await run({ node: fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } }), store, balances: {} });

    expect(store.state.processedTxs).toEqual({ [tx.hash]: 105 });
  });

  it('drops a row older than the TTL', async () => {
    const store = memoryStore({ rows: [row(SIPA_A, NOW - CONFIG.rowTtlSeconds - 1)] });

    const { value: stats } = await run({ node: fakeNode({ logs: [], txs: {} }), store, balances: { [SIPA_A]: 5n } });

    expect(stats.get('v1')).toEqual({ open: 0, unswept: 0, oldestUnsweptAgeSeconds: 0 });
    expect(store.state.rows).toEqual([]);
  });

  it('ignores operations that are not immediate sweeps', async () => {
    const balance = buildSipaSweepOperation({
      ...sweepParams(SIPA_A),
      condition: L1OperationCondition.balance(EthAddress.fromString(TOKEN), EthAddress.fromString(SIPA_A)),
    });
    const foreign: BroadcastL1Operation = {
      target: EthAddress.fromString(EXECUTOR),
      payoutToken: EthAddress.fromString(TOKEN),
      calldata: Buffer.from('a9059cbb', 'hex'),
      condition: L1OperationCondition.immediate(),
    };
    const tx = broadcast(105, NOW - 60, [balance, foreign, sweepOf(SIPA_B)]);
    const store = memoryStore();

    await run({ node: fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } }), store, balances: { [SIPA_B]: 1n } });

    expect(store.state.rows.map(r => r.sipa)).toEqual([SIPA_B]);
  });

  it('skips an entry without a broadcaster and reports the entries it scanned', async () => {
    const manifest = manifestOf([entry(PORTAL_A, broadcasterA), entry(PORTAL_B, undefined, 'v2')]);
    const node = fakeNode({ logs: [], txs: {} });

    const { value: stats } = await updateSipaSweeps({
      client: fakeClient({}) as unknown as PublicClient,
      manifest,
      nodes: new Map([
        ['v1', node],
        ['v2', node],
      ]),
      store: memoryStore(),
      config: CONFIG,
      nowSeconds: NOW,
      extractOperations: extract,
    });

    expect([...stats.keys()]).toEqual(['v1']);
  });

  it('scans each distinct broadcaster once', async () => {
    const manifest = manifestOf([entry(PORTAL_A, broadcasterA), entry(PORTAL_B, broadcasterB, 'v2')]);
    const node = fakeNode({ logs: [], txs: {} });

    await updateSipaSweeps({
      client: fakeClient({}) as unknown as PublicClient,
      manifest,
      nodes: new Map([
        ['v1', node],
        ['v2', node],
      ]),
      store: memoryStore(),
      config: CONFIG,
      nowSeconds: NOW,
      extractOperations: extract,
    });

    expect(node.queries.map(query => query.contract)).toEqual([broadcasterA.toString(), broadcasterB.toString()]);
  });
});

function run(args: {
  node: ReturnType<typeof fakeNode>;
  store: ReturnType<typeof memoryStore>;
  balances: Record<string, bigint>;
}) {
  return updateSipaSweeps({
    client: fakeClient(args.balances) as unknown as PublicClient,
    manifest: manifestOf([entry(PORTAL_A, broadcasterA)]),
    nodes: new Map([['v1', args.node]]),
    store: args.store,
    config: CONFIG,
    nowSeconds: NOW,
    extractOperations: extract,
  });
}

function extract(tx: unknown): Promise<BroadcastL1Operation[]> {
  return Promise.resolve((tx as FakeTx).operations);
}

function sweepParams(sipa: Address) {
  return {
    sipa,
    sweepArgs: { token: TOKEN, relayer: EXECUTOR, intentData: '0x' as const, proofs: '0x' as const },
    payoutToken: TOKEN,
    condition: L1OperationCondition.immediate(),
  };
}

function sweepOf(sipa: Address): BroadcastL1Operation {
  return buildSipaSweepOperation(sweepParams(sipa));
}

function broadcast(blockNumber: number, timestamp: number, operations: BroadcastL1Operation[]) {
  const txHash = TxHash.random();
  return {
    hash: txHash.toString(),
    tx: { operations },
    log: { txHash, blockNumber, blockTimestamp: BigInt(timestamp) },
  };
}

function row(sipa: Address, firstSeen: number) {
  return { label: 'v1', sipa, token: TOKEN, firstSeen, l2TxHash: TxHash.random().toString() };
}

function fakeNode(args: { logs: FakeLog[]; txs: Record<string, FakeTx> }) {
  const queries: { fromBlock: number; toBlock: number; contract: string }[] = [];
  const txReads: string[] = [];
  const node = {
    queries,
    txReads,
    getBlockData: (tag: 'proposed' | 'proven') =>
      Promise.resolve({ header: { globalVariables: { blockNumber: tag === 'proposed' ? HEAD : PROVEN } } }),
    getPublicLogsByTags: (query: { contractAddress: AztecAddress; fromBlock: number; toBlock: number }) => {
      queries.push({ fromBlock: query.fromBlock, toBlock: query.toBlock, contract: query.contractAddress.toString() });
      return Promise.resolve([
        args.logs.filter(log => log.blockNumber >= query.fromBlock && log.blockNumber < query.toBlock),
      ]);
    },
    getTxByHash: (txHash: TxHash) => {
      txReads.push(txHash.toString());
      return Promise.resolve(args.txs[txHash.toString()]);
    },
  };
  return node as typeof node & ObserverNode;
}

function fakeClient(balances: Record<string, bigint>) {
  return {
    readContract: (call: { functionName: string; args: [Address] }) => {
      expect(call.functionName).toBe('balanceOf');
      return Promise.resolve(balances[call.args[0]] ?? 0n);
    },
  };
}

function memoryStore(initial: Partial<SipaSweepState> = {}) {
  const store = {
    state: { ...emptySipaSweepState(), ...initial } as SipaSweepState,
    load: () => Promise.resolve(structuredClone(store.state)),
    save: (state: SipaSweepState) => {
      store.state = structuredClone(state);
      return Promise.resolve();
    },
  };
  return store as typeof store & SipaSweepStore;
}

function manifestOf(deployments: Record<string, unknown>[]): DeploymentManifest {
  return parseManifest('https://manifests.example/dev.v4.json', { schemaVersion: '4', deployments });
}

function entry(portal: Address, broadcaster: AztecAddress | undefined, label = 'v1'): Record<string, unknown> {
  return {
    portal,
    label,
    chainId: '11155111',
    token: TOKEN,
    sipaFactory: '0x0000000000000000000000000000000000000004',
    accountFactory: '0x0000000000000000000000000000000000000005',
    nameRegistry: '0x0000000000000000000000000000000000000006',
    depositSubsidy: '0x0000000000000000000000000000000000000007',
    withdrawalSubsidy: '0x0000000000000000000000000000000000000008',
    proverSubsidy: '0x0000000000000000000000000000000000000009',
    fpcFunder: '0x000000000000000000000000000000000000000a',
    l2Token: L2_TOKEN,
    rollupVersion: '3',
    ...(broadcaster === undefined ? {} : { l2Broadcaster: broadcaster.toString() }),
  };
}
