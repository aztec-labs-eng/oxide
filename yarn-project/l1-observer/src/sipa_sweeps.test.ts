import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash } from '@aztec/stdlib/tx';

import { buildSipaDeployAndSweepOperation, buildSipaSweepOperation } from '@oxide/l1-contracts/sipa_sweep_operation.js';
import {
  type SwapEscrowArgs,
  SwapRoute,
  encodeSwapEscrowDeploy,
  predictSwapEscrowAddressLocally,
} from '@oxide/l1-contracts/swap_on_withdraw.js';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { beforeAll, describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import type { DeploymentManifest } from './deployment_manifest.js';
import {
  type SipaSweepRow,
  type SipaSweepState,
  type SipaSweepStore,
  emptySipaSweepState,
} from './sipa_sweep_store.js';
import { updateSipaSweeps } from './sipa_sweeps.js';
import { SIPA_FACTORY, TOKEN, ZERO_ADDRESS, blockData, entry, manifestOf } from './test_helpers.js';

const NOW = 1_700_000_000;
const HEAD = 110;
const PROVEN = 100;
const CONFIG = { stuckAfterSeconds: 3_600, rowTtlSeconds: 1_209_600 };
const SIPA_A = '0x1111111111111111111111111111111111111111' as Address;
const SIPA_B = '0x2222222222222222222222222222222222222222' as Address;
const SIPA_C = '0x3333333333333333333333333333333333333333' as Address;
const SIPA_D = '0x5555555555555555555555555555555555555555' as Address;
const SIPA_E = '0x9999999999999999999999999999999999999999' as Address;
const SIPA_F = '0x8888888888888888888888888888888888888888' as Address;
const EXECUTOR = '0x4444444444444444444444444444444444444444' as Address;
const OTHER_FACTORY = '0x6666666666666666666666666666666666666666' as Address;
const SWAP_FACTORY = '0x0000000000000000000000000000000000000333' as Address;
const IMPLEMENTATION = '0x7777777777777777777777777777777777777777' as Address;
const BAD_TOKEN = '0x0000000000000000000000000000000000000222' as Address;
const RECOVERY = `0x${'88'.repeat(32)}` as Hex;
const INTENT_D = `0x${'dd'.repeat(32)}` as Hex;
const PORTAL_B = '0x00000000000000000000000000000000000000bb' as Address;
const PORTAL_C = '0x00000000000000000000000000000000000000cc' as Address;
const SWAP_ARGS: SwapEscrowArgs = {
  route: SwapRoute.USDC,
  recipient: EXECUTOR,
  recoveryCommitment: RECOVERY,
  relayerTip: 2n,
  nonce: INTENT_D,
};
const ESCROW = predictSwapEscrowAddressLocally(SWAP_FACTORY, SWAP_ARGS);
const EMPTY = { open: 0, dust: 0, unswept: 0, oldestUnsweptAgeSeconds: 0 };

let broadcasterA: AztecAddress;

beforeAll(async () => {
  broadcasterA = await AztecAddress.random();
});

type FakeTx = { operations: BroadcastL1Operation[] };
type FakeLog = { txHash: TxHash; blockNumber: number; blockTimestamp: bigint };

describe('updateSipaSweeps', () => {
  it('opens a row per new sweep, counts the old one as unswept, and commits the cursor to the proven tip', async () => {
    const old = broadcast(103, NOW - 4_000, [sweepOf(SIPA_B)]);
    const young = broadcast(105, NOW - 60, [sweepOf(SIPA_A)]);
    const node = fakeNode({ logs: [old.log, young.log], txs: { [old.hash]: old.tx, [young.hash]: young.tx } });
    const store = memoryStore({ processedTxs: { '0x01': 90 } });

    const { value, failures } = await run({ node, store, balances: { [SIPA_A]: 5n, [SIPA_B]: 5n } });

    expect(failures).toEqual([]);
    expect([...value.sweeps]).toEqual([['v1', { open: 2, dust: 0, unswept: 1, oldestUnsweptAgeSeconds: 4_000 }]]);
    expect([...value.swaps]).toEqual([['v1', EMPTY]]);
    expect(store.state.rows).toEqual([
      { label: 'v1', holder: SIPA_B, token: TOKEN, firstSeen: NOW - 4_000, l2TxHash: old.hash, floor: '2' },
      { label: 'v1', holder: SIPA_A, token: TOKEN, firstSeen: NOW - 60, l2TxHash: young.hash, floor: '2' },
    ]);
    expect(store.state.cursorByBroadcaster).toEqual({ [broadcasterA.toString()]: PROVEN });
    expect(store.state.processedTxs).toEqual({ [old.hash]: 103, [young.hash]: 105 });
    expect(node.queries).toEqual([{ fromBlock: PROVEN + 1, toBlock: HEAD + 1, contract: broadcasterA.toString() }]);
  });

  it('settles the rows: zero closes, dust waits, a sweepable row outlives the TTL, dust and unfunded rows do not', async () => {
    const stale = NOW - CONFIG.rowTtlSeconds - 1;
    const store = memoryStore({
      rows: [
        row(SIPA_A, NOW - 60),
        row(SIPA_B, stale),
        { ...row(SIPA_C, stale), floor: '10' },
        { ...row(SIPA_D, stale), unfunded: true },
        { ...row(SIPA_E, NOW - 60), unfunded: true },
        { ...row(SIPA_F, NOW - 4_000), floor: '10' },
      ],
    });

    const { value, failures } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [SIPA_A]: 0n, [SIPA_B]: 5n, [SIPA_C]: 10n, [SIPA_F]: 10n },
    });

    expect(failures).toEqual([]);
    expect(store.state.rows.map(r => r.holder)).toEqual([SIPA_B, SIPA_E, SIPA_F]);
    expect(value.sweeps.get('v1')).toEqual({
      open: 2,
      dust: 1,
      unswept: 1,
      oldestUnsweptAgeSeconds: CONFIG.rowTtlSeconds + 1,
    });
  });

  it('keeps a row whose balance read fails, even past the TTL, reports the label, and publishes no datapoint', async () => {
    const failure = new Error('balance read failed');
    const store = memoryStore({ rows: [row(SIPA_A, NOW - CONFIG.rowTtlSeconds - 1), row(SIPA_B, NOW - 4_000)] });

    const { value, failures } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [SIPA_A]: failure, [SIPA_B]: 5n },
    });

    expect(store.state.rows.map(r => r.holder)).toEqual([SIPA_A, SIPA_B]);
    expect([...value.sweeps.keys()]).toEqual([]);
    expect([...value.swaps.keys()]).toEqual(['v1']);
    expect(failures).toEqual([{ label: 'v1', error: failure }]);
  });

  it('reads a missing broadcast tx again while its block is unproven, and gives up once the block is proven', async () => {
    const proven = broadcast(95, NOW - 600, [sweepOf(SIPA_A)]);
    const pending = broadcast(105, NOW - 60, [sweepOf(SIPA_B)]);
    const node = fakeNode({ logs: [proven.log, pending.log], txs: {} });
    const store = memoryStore({ cursorByBroadcaster: { [broadcasterA.toString()]: 90 } });

    await run({ node, store, balances: {} });
    await run({ node, store, balances: {} });

    expect(store.state.rows).toEqual([]);
    expect(store.state.processedTxs).toEqual({});
    expect(node.txReads).toEqual([proven.hash, pending.hash, pending.hash]);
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

  it('opens rows only for sweeps of a SIPA of an entry whose token has code', async () => {
    const foreign: BroadcastL1Operation = {
      target: EthAddress.fromString(EXECUTOR),
      payoutToken: EthAddress.fromString(TOKEN),
      calldata: Buffer.from('a9059cbb', 'hex'),
      condition: L1OperationCondition.immediate(),
    };
    const tx = broadcast(105, NOW - 60, [
      foreign,
      sweepOf(SIPA_C),
      deployAndSweepOf(SIPA_C, SIPA_FACTORY, INTENT_D),
      deployAndSweepOf(SIPA_D, OTHER_FACTORY, INTENT_D),
      sweepOf(SIPA_B, BAD_TOKEN),
      sweepOf(SIPA_B),
      deployAndSweepOf(SIPA_D, SIPA_FACTORY, INTENT_D),
    ]);
    const store = memoryStore();

    const { client } = await run({
      node: fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } }),
      store,
      balances: { [SIPA_B]: 1n, [SIPA_D]: 1n },
      blessed: { [SIPA_FACTORY]: [SIPA_B] },
      predicted: { [INTENT_D]: SIPA_D },
    });

    expect(store.state.rows.map(r => [r.holder, r.token])).toEqual([
      [SIPA_B, TOKEN],
      [SIPA_D, TOKEN],
    ]);
    expect(client.feeReads).toEqual([SIPA_B, IMPLEMENTATION]);
  });

  it('keeps a balance-conditioned sweep unfunded until the SIPA holds a balance, then ages it from the funding', async () => {
    const conditional = buildSipaSweepOperation({
      ...sweepParams(SIPA_A),
      condition: L1OperationCondition.balance(EthAddress.fromString(TOKEN), EthAddress.fromString(SIPA_A)),
    });
    const tx = broadcast(105, NOW - 60, [conditional]);
    const node = fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } });
    const store = memoryStore();

    const waiting = await run({ node, store, balances: {} });
    expect(store.state.rows).toEqual([
      { label: 'v1', holder: SIPA_A, token: TOKEN, firstSeen: NOW - 60, l2TxHash: tx.hash, floor: '2', unfunded: true },
    ]);
    expect(waiting.value.sweeps.get('v1')).toEqual(EMPTY);

    const funded = await run({ node, store, balances: { [SIPA_A]: 5n }, nowSeconds: NOW + 100 });
    expect(store.state.rows).toEqual([
      { label: 'v1', holder: SIPA_A, token: TOKEN, firstSeen: NOW + 100, l2TxHash: tx.hash, floor: '2' },
    ]);
    expect(funded.value.sweeps.get('v1')).toEqual({ open: 1, dust: 0, unswept: 0, oldestUnsweptAgeSeconds: 0 });

    const stuck = await run({ node, store, balances: { [SIPA_A]: 5n }, nowSeconds: NOW + 4_100 });
    expect(stuck.value.sweeps.get('v1')).toEqual({ open: 1, dust: 0, unswept: 1, oldestUnsweptAgeSeconds: 4_000 });
  });

  it('attributes a sweep on a shared broadcaster to the entry whose factory recognises the SIPA', async () => {
    const manifest = manifestOf([
      entry({ l2Broadcaster: broadcasterA.toString() }),
      entry({ portal: PORTAL_B, label: 'v2' }),
      entry({ portal: PORTAL_C, label: 'v3', sipaFactory: OTHER_FACTORY, l2Broadcaster: broadcasterA.toString() }),
    ]);
    const tx = broadcast(105, NOW - 60, [sweepOf(SIPA_A), sweepOf(SIPA_B)]);
    const node = fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } });
    const store = memoryStore();

    const { value } = await updateSipaSweeps({
      client: fakeClient({
        balances: { [SIPA_A]: 1n, [SIPA_B]: 1n },
        blessed: { [SIPA_FACTORY]: [SIPA_A], [OTHER_FACTORY]: [SIPA_B] },
      }) as unknown as PublicClient,
      manifest,
      nodes: new Map([
        ['v1', node],
        ['v2', node],
        ['v3', node],
      ]),
      store,
      config: CONFIG,
      nowSeconds: NOW,
      extractOperations: extract,
    });

    expect(store.state.rows.map(r => [r.label, r.holder])).toEqual([
      ['v1', SIPA_A],
      ['v3', SIPA_B],
    ]);
    expect([...value.sweeps.keys()]).toEqual(['v1', 'v3']);
    expect(node.queries.map(query => query.contract)).toEqual([broadcasterA.toString()]);
  });

  it('tracks a swap escrow from its broadcast: waiting, funded, unexecuted, then closed by the swap', async () => {
    const manifest = swapManifest();
    const tx = broadcast(105, NOW - 60, [swapOf(SWAP_ARGS)]);
    const node = fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } });
    const store = memoryStore();

    const waiting = await run({ node, store, manifest, balances: {} });
    expect(store.state.rows).toEqual([
      {
        kind: 'swap',
        label: 'v1',
        holder: ESCROW,
        token: TOKEN,
        firstSeen: NOW - 60,
        l2TxHash: tx.hash,
        floor: '2',
        unfunded: true,
      },
    ]);
    expect(waiting.value.swaps.get('v1')).toEqual(EMPTY);
    expect(waiting.value.sweeps.get('v1')).toEqual(EMPTY);

    const funded = await run({ node, store, manifest, balances: { [ESCROW]: 5n }, nowSeconds: NOW + 100 });
    expect(funded.value.swaps.get('v1')).toEqual({ open: 1, dust: 0, unswept: 0, oldestUnsweptAgeSeconds: 0 });

    const stuck = await run({ node, store, manifest, balances: { [ESCROW]: 5n }, nowSeconds: NOW + 4_100 });
    expect(stuck.value.swaps.get('v1')).toEqual({ open: 1, dust: 0, unswept: 1, oldestUnsweptAgeSeconds: 4_000 });

    const swapped = await run({ node, store, manifest, balances: {}, nowSeconds: NOW + 4_200 });
    expect(store.state.rows).toEqual([]);
    expect(swapped.value.swaps.get('v1')).toEqual(EMPTY);
  });

  it('ignores a swap whose escrow the entry factory does not predict or whose factory is not in the manifest', async () => {
    const other = { ...SWAP_ARGS, nonce: RECOVERY };
    const escrowOther = predictSwapEscrowAddressLocally(SWAP_FACTORY, other);
    const tx = broadcast(105, NOW - 60, [
      swapOf(SWAP_ARGS, SWAP_FACTORY, escrowOther),
      swapOf(SWAP_ARGS, OTHER_FACTORY),
      swapOf(other),
    ]);
    const store = memoryStore();

    const { value } = await run({
      node: fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } }),
      store,
      manifest: swapManifest(),
      balances: { [escrowOther]: 2n },
    });

    expect(store.state.rows.map(r => r.holder)).toEqual([escrowOther]);
    expect(value.swaps.get('v1')).toEqual({ open: 1, dust: 1, unswept: 0, oldestUnsweptAgeSeconds: 0 });
  });
});

async function run(args: {
  node: ReturnType<typeof fakeNode>;
  store: ReturnType<typeof memoryStore>;
  balances: Record<string, bigint | Error>;
  blessed?: Record<string, Address[]>;
  predicted?: Record<Hex, Address>;
  manifest?: DeploymentManifest;
  nowSeconds?: number;
}) {
  const client = fakeClient({
    balances: args.balances,
    blessed: args.blessed ?? { [SIPA_FACTORY]: [SIPA_A, SIPA_B] },
    predicted: args.predicted,
  });
  const result = await updateSipaSweeps({
    client: client as unknown as PublicClient,
    manifest: args.manifest ?? manifestOf([entry({ l2Broadcaster: broadcasterA.toString() })]),
    nodes: new Map([['v1', args.node]]),
    store: args.store,
    config: CONFIG,
    nowSeconds: args.nowSeconds ?? NOW,
    extractOperations: extract,
  });
  return { ...result, client };
}

function swapManifest(): DeploymentManifest {
  return manifestOf([entry({ l2Broadcaster: broadcasterA.toString(), swapEscrowFactory: SWAP_FACTORY })]);
}

function extract(tx: unknown): Promise<BroadcastL1Operation[]> {
  return Promise.resolve((tx as FakeTx).operations);
}

function sweepParams(sipa: Address, token: Address = TOKEN) {
  return {
    sipa,
    sweepArgs: { token, relayer: EXECUTOR, intentData: '0x' as const, proofs: '0x' as const },
    payoutToken: TOKEN,
    condition: L1OperationCondition.immediate(),
  };
}

function sweepOf(sipa: Address, token: Address = TOKEN): BroadcastL1Operation {
  return buildSipaSweepOperation(sweepParams(sipa, token));
}

function deployAndSweepOf(sipa: Address, factory: Address, intentHash: Hex): BroadcastL1Operation {
  return buildSipaDeployAndSweepOperation({
    ...sweepParams(sipa),
    sipaFactory: factory,
    deployArgs: {
      implementation: IMPLEMENTATION,
      intentHash,
      recoveryCommitment: RECOVERY,
      rollupVersion: 3n,
      resweepable: true,
    },
  });
}

function swapOf(
  args: SwapEscrowArgs,
  factory: Address = SWAP_FACTORY,
  escrow: Address = predictSwapEscrowAddressLocally(factory, args),
): BroadcastL1Operation {
  return {
    target: EthAddress.fromString(factory),
    payoutToken: EthAddress.fromString(TOKEN),
    calldata: Buffer.from(encodeSwapEscrowDeploy(args).slice(2), 'hex'),
    condition: L1OperationCondition.balance(EthAddress.fromString(TOKEN), EthAddress.fromString(escrow)),
  };
}

function broadcast(blockNumber: number, timestamp: number, operations: BroadcastL1Operation[]) {
  const txHash = TxHash.random();
  return {
    hash: txHash.toString(),
    tx: { operations },
    log: { txHash, blockNumber, blockTimestamp: BigInt(timestamp) },
  };
}

function row(holder: Address, firstSeen: number): SipaSweepRow {
  return { label: 'v1', holder, token: TOKEN, firstSeen, l2TxHash: TxHash.random().toString(), floor: '2' };
}

function fakeNode(args: { logs: FakeLog[]; txs: Record<string, FakeTx> }) {
  const queries: { fromBlock: number; toBlock: number; contract: string }[] = [];
  const txReads: string[] = [];
  const node = {
    queries,
    txReads,
    getBlockData: (tag: 'proposed' | 'proven') => Promise.resolve(blockData(tag === 'proposed' ? HEAD : PROVEN)),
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

function fakeClient(args: {
  balances?: Record<string, bigint | Error>;
  blessed?: Record<string, Address[]>;
  predicted?: Record<Hex, Address>;
}) {
  const feeReads: Address[] = [];
  return {
    feeReads,
    getCode: (call: { address: Address }) => Promise.resolve(call.address === TOKEN ? '0x6001' : '0x'),
    readContract: (call: { address: Address; functionName: string; args?: unknown[] }) => {
      switch (call.functionName) {
        case 'balanceOf': {
          const balance = args.balances?.[call.args![0] as Address] ?? 0n;
          return balance instanceof Error ? Promise.reject(balance) : Promise.resolve(balance);
        }
        case 'depositFee':
          feeReads.push(call.address);
          return Promise.resolve(2n);
        case 'isBlessed':
          return Promise.resolve((args.blessed?.[call.address] ?? []).includes(call.args![0] as Address));
        default:
          expect(call.functionName).toBe('predictSIPA');
          return Promise.resolve(args.predicted?.[call.args![1] as Hex] ?? ZERO_ADDRESS);
      }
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
