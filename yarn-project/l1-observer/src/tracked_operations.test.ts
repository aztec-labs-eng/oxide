import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';

import {
  CctpBridgeRoute,
  CctpFinality,
  encodeCctpBridgeEscrowDeploy,
} from '@oxide/l1-contracts/cctp_bridge_on_withdraw.js';
import { MULTICALL3_ADDRESS, buildSipaSweepOperation } from '@oxide/l1-contracts/sipa_sweep_operation.js';
import { SwapRoute, encodeSwapEscrowDeploy } from '@oxide/l1-contracts/swap_on_withdraw.js';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { beforeAll, describe, expect, it } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import type { ObserverNode } from './aztec_node.js';
import { TOKEN, blockData, entry, manifestOf } from './test_helpers.js';
import {
  type TrackedOperationRow,
  type TrackedOperationState,
  type TrackedOperationStore,
  emptyTrackedOperationState,
} from './tracked_operation_store.js';
import { updateTrackedOperations } from './tracked_operations.js';

const NOW = 1_700_000_000;
const HEAD = 110;
const PROVEN = 100;
const CONFIG = { stuckAfterSeconds: 1_800, rowTtlSeconds: 1_209_600 };
const TIP = 7n;
const ESCROW_A = '0x1111111111111111111111111111111111111111' as Address;
const ESCROW_B = '0x2222222222222222222222222222222222222222' as Address;
const ESCROW_C = '0x3333333333333333333333333333333333333333' as Address;
const ESCROW_D = '0x5555555555555555555555555555555555555555' as Address;
const FACTORY = '0x4444444444444444444444444444444444444444' as Address;
const OTHER_TOKEN = '0x0000000000000000000000000000000000000222' as Address;
const RECOVERY = `0x${'88'.repeat(32)}` as Hex;
const NONCE = `0x${'01'.repeat(32)}` as Hex;

let broadcasterA: AztecAddress;

beforeAll(async () => {
  broadcasterA = await AztecAddress.random();
});

type FakeTx = { operations: BroadcastL1Operation[] };
type FakeLog = { txHash: TxHash; blockNumber: number; blockTimestamp: bigint };

describe('updateTrackedOperations', () => {
  it('opens a row per swap or bridge escrow broadcast and ignores other operations', async () => {
    const swap = broadcast(103, NOW - 600, [swapOf(ESCROW_A), sweepOf(ESCROW_C)]);
    const bridge = broadcast(105, NOW - 60, [bridgeOf(ESCROW_B), swapOf(ESCROW_D, OTHER_TOKEN)]);
    const node = fakeNode({ logs: [swap.log, bridge.log], txs: { [swap.hash]: swap.tx, [bridge.hash]: bridge.tx } });
    const store = memoryStore();

    const { value: stats, failures } = await run({ node, store, balances: { [ESCROW_A]: TIP + 1n } });

    expect(failures).toEqual([]);
    expect(stats.get('v1')).toEqual({ unexecuted: 0, oldestUnexecutedAgeSeconds: 0 });
    expect(store.state.rows).toEqual([
      {
        label: 'v1',
        kind: 'swap',
        recipient: ESCROW_A,
        token: TOKEN,
        threshold: TIP.toString(),
        l2TxHash: swap.hash,
        l2BlockNumber: 103,
        broadcastAt: NOW - 600,
        firstSeen: NOW,
        fundedAt: NOW,
      },
      {
        label: 'v1',
        kind: 'bridge',
        recipient: ESCROW_B,
        token: TOKEN,
        threshold: TIP.toString(),
        l2TxHash: bridge.hash,
        l2BlockNumber: 105,
        broadcastAt: NOW - 60,
        firstSeen: NOW,
      },
    ]);
    expect(store.state.cursorByBroadcaster).toEqual({ [broadcasterA.toString()]: PROVEN });
    expect(store.state.processedTxs).toEqual({ [swap.hash]: 103, [bridge.hash]: 105 });
  });

  it('counts an escrow funded above the relayer tip for longer than the threshold as unexecuted', async () => {
    const store = memoryStore({
      rows: [
        { ...row(ESCROW_A), fundedAt: NOW - 4_000 },
        { ...row(ESCROW_B, 'bridge'), fundedAt: NOW - 2_000 },
        { ...row(ESCROW_C), fundedAt: NOW - 60 },
        row(ESCROW_D),
      ],
    });

    const { value: stats, failures } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [ESCROW_A]: 100n, [ESCROW_B]: 100n, [ESCROW_C]: 100n, [ESCROW_D]: 100n },
    });

    expect(failures).toEqual([]);
    expect(stats.get('v1')).toEqual({ unexecuted: 2, oldestUnexecutedAgeSeconds: 4_000 });
    expect(store.state.rows.map(r => [r.recipient, r.fundedAt])).toEqual([
      [ESCROW_A, NOW - 4_000],
      [ESCROW_B, NOW - 2_000],
      [ESCROW_C, NOW - 60],
      [ESCROW_D, NOW],
    ]);
  });

  it('drops a funded escrow once its balance is at or below the relayer tip, because it ran', async () => {
    const store = memoryStore({
      rows: [{ ...row(ESCROW_A), fundedAt: NOW - 4_000 }, { ...row(ESCROW_B), fundedAt: NOW - 4_000 }, row(ESCROW_C)],
    });

    const { value: stats } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [ESCROW_A]: 0n, [ESCROW_B]: TIP, [ESCROW_C]: TIP },
    });

    expect(stats.get('v1')).toEqual({ unexecuted: 0, oldestUnexecutedAgeSeconds: 0 });
    expect(store.state.rows.map(r => r.recipient)).toEqual([ESCROW_C]);
  });

  it('drops an unfunded escrow after the row TTL', async () => {
    const store = memoryStore({
      rows: [{ ...row(ESCROW_A), firstSeen: NOW - CONFIG.rowTtlSeconds - 1 }, row(ESCROW_B)],
    });

    await run({ node: fakeNode({ logs: [], txs: {} }), store, balances: {} });

    expect(store.state.rows.map(r => r.recipient)).toEqual([ESCROW_B]);
  });

  it('keeps a row whose balance read fails and reports the label', async () => {
    const failure = new Error('balance read failed');
    const store = memoryStore({ rows: [{ ...row(ESCROW_A), fundedAt: NOW - 4_000 }] });

    const { value: stats, failures } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [ESCROW_A]: failure },
    });

    expect(failures).toEqual([{ label: 'v1', error: failure }]);
    expect(stats.get('v1')).toEqual({ unexecuted: 1, oldestUnexecutedAgeSeconds: 4_000 });
    expect(store.state.rows).toHaveLength(1);
  });
});

async function run(args: {
  node: ReturnType<typeof fakeNode>;
  store: ReturnType<typeof memoryStore>;
  balances: Record<string, bigint | Error>;
}) {
  const result = await updateTrackedOperations({
    client: fakeClient(args.balances) as unknown as PublicClient,
    manifest: manifestOf([entry({ l2Broadcaster: broadcasterA.toString() })]),
    nodes: new Map([['v1', args.node]]),
    store: args.store,
    config: CONFIG,
    nowSeconds: NOW,
    extractOperations: tx => Promise.resolve((tx as unknown as FakeTx).operations),
  });
  return result;
}

function swapOf(escrow: Address, token: Address = TOKEN): BroadcastL1Operation {
  const calldata = encodeSwapEscrowDeploy({
    route: SwapRoute.USDC,
    recipient: ESCROW_C,
    daiForGas: 0n,
    minEthForGas: 0n,
    recoveryCommitment: RECOVERY,
    relayerTip: TIP,
    nonce: NONCE,
  });
  return operationOf(calldata, token, escrow);
}

function bridgeOf(escrow: Address): BroadcastL1Operation {
  const calldata = encodeCctpBridgeEscrowDeploy({
    route: CctpBridgeRoute.Direct,
    destinationDomain: 6,
    recipient: ESCROW_C,
    minFinalityThreshold: CctpFinality.Standard,
    maxFee: 0n,
    recoveryCommitment: RECOVERY,
    relayerTip: TIP,
    nonce: NONCE,
  });
  return operationOf(calldata, TOKEN, escrow);
}

function operationOf(calldata: Hex, token: Address, escrow: Address): BroadcastL1Operation {
  return {
    target: EthAddress.fromString(FACTORY),
    payoutToken: EthAddress.fromString(token),
    calldata: Buffer.from(calldata.slice(2), 'hex'),
    condition: L1OperationCondition.balance(EthAddress.fromString(token), EthAddress.fromString(escrow)),
  };
}

function sweepOf(sipa: Address): BroadcastL1Operation {
  return buildSipaSweepOperation({
    sipa,
    sweepArgs: { token: TOKEN, relayer: FACTORY, intentData: '0x', proofs: '0x' },
    payoutToken: TOKEN,
    condition: L1OperationCondition.balance(EthAddress.fromString(TOKEN), EthAddress.fromString(sipa)),
  });
}

function broadcast(blockNumber: number, timestamp: number, operations: BroadcastL1Operation[]) {
  const txHash = TxHash.random();
  return {
    hash: txHash.toString(),
    tx: { operations },
    log: { txHash, blockNumber, blockTimestamp: BigInt(timestamp) },
  };
}

function row(recipient: Address, kind: TrackedOperationRow['kind'] = 'swap'): TrackedOperationRow {
  return {
    label: 'v1',
    kind,
    recipient,
    token: TOKEN,
    threshold: TIP.toString(),
    l2TxHash: TxHash.random().toString(),
    l2BlockNumber: 90,
    broadcastAt: NOW - 5_000,
    firstSeen: NOW - 5_000,
  };
}

function fakeNode(args: { logs: FakeLog[]; txs: Record<string, FakeTx> }) {
  const node = {
    getBlockData: (tag: 'proposed' | 'proven') => Promise.resolve(blockData(tag === 'proposed' ? HEAD : PROVEN)),
    getPublicLogsByTags: (query: { fromBlock: number; toBlock: number }) =>
      Promise.resolve([args.logs.filter(log => log.blockNumber >= query.fromBlock && log.blockNumber < query.toBlock)]),
    getTxByHash: (txHash: TxHash) => Promise.resolve(args.txs[txHash.toString()]),
  };
  return node as typeof node & ObserverNode;
}

function fakeClient(balances: Record<string, bigint | Error>) {
  return {
    multicall: (call: { contracts: { args: readonly unknown[] }[]; multicallAddress: Address }) => {
      expect(call.multicallAddress).toBe(MULTICALL3_ADDRESS);
      return Promise.resolve(
        call.contracts.map(contract => {
          const balance = balances[contract.args[0] as Address] ?? 0n;
          return balance instanceof Error
            ? { status: 'failure', error: balance }
            : { status: 'success', result: balance };
        }),
      );
    },
  };
}

function memoryStore(initial: Partial<TrackedOperationState> = {}) {
  const store = {
    state: { ...emptyTrackedOperationState(), ...initial } as TrackedOperationState,
    load: () => Promise.resolve(structuredClone(store.state)),
    save: (state: TrackedOperationState) => {
      store.state = structuredClone(state);
      return Promise.resolve();
    },
  };
  return store as typeof store & TrackedOperationStore;
}
