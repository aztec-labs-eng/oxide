import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { OxidePortalAbi } from '@oxide/l1-contracts/abis/OxidePortal.js';
import {
  CctpBridgeRoute,
  CctpFinality,
  encodeCctpBridgeEscrowDeploy,
} from '@oxide/l1-contracts/cctp_bridge_on_withdraw.js';
import { predictEscrowAddressLocally } from '@oxide/l1-contracts/escrow.js';
import { LegacyFrozenDepositRefundAbi } from '@oxide/l1-contracts/l1_operation_kind.js';
import { MULTICALL3_ADDRESS, buildSipaSweepOperation } from '@oxide/l1-contracts/sipa_sweep_operation.js';
import { SwapRoute, encodeSwapEscrowDeploy } from '@oxide/l1-contracts/swap_on_withdraw.js';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { beforeAll, describe, expect, it } from '@jest/globals';
import {
  type Address,
  type Hex,
  type PublicClient,
  RawContractError,
  encodeErrorResult,
  encodeFunctionData,
  getAddress,
  slice,
} from 'viem';

import type { ObserverNode } from './aztec_node.js';
import type { Deadline } from './checks.js';
import { PORTAL, TOKEN, ZERO_ADDRESS, blockData, entry, manifestOf } from './test_helpers.js';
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
const CONFIG = {
  stuckAfterSeconds: 1_800,
  refundResimulateAfterSeconds: 3_600,
  rowTtlSeconds: 1_209_600,
  unfundedRowTtlSeconds: 14_400,
  lookbackBlocks: 0,
};
const GAS = 100_000n;
const USD_PER_ETH = 2_000n * 10n ** 8n;
const FEED = '0x9999999999999999999999999999999999999999' as Address;
const TIP = 7n;
const ESCROW_A = '0x1111111111111111111111111111111111111111' as Address;
const ESCROW_B = '0x2222222222222222222222222222222222222222' as Address;
const ESCROW_C = '0x3333333333333333333333333333333333333333' as Address;
const ESCROW_D = '0x5555555555555555555555555555555555555555' as Address;
const FACTORY = '0x4444444444444444444444444444444444444444' as Address;
const BRIDGE_FACTORY = '0x6666666666666666666666666666666666666666' as Address;
const FOREIGN_FACTORY = '0x7777777777777777777777777777777777777777' as Address;
const RECOVERY = `0x${'88'.repeat(32)}` as Hex;
const SENDER = '0x000000000000000000000000000000000000dEaD';
const REVERTS = '0xbad0' as Hex;
const OUTAGE = '0xdead' as Hex;
const OLD_PORTAL = '0x0000000000000000000000000000000000000201' as Address;
const MIGRATION_EXECUTOR = '0x0000000000000000000000000000000000000302' as Address;
const NULLIFIER_A = `0x${'a1'.repeat(32)}` as Hex;
const NULLIFIER_B = `0x${'b2'.repeat(32)}` as Hex;
const NULLIFIER_C = `0x${'c3'.repeat(32)}` as Hex;
const NULLIFIER_REVERTS = `0x${'d4'.repeat(32)}` as Hex;
const IDLE = {
  unexecuted: 0,
  oldestUnexecutedAgeSeconds: 0,
  capped: 0,
  factories: 2,
  refundPending: 0,
  refundPendingOldestAgeSeconds: 0,
};

let broadcasterA: AztecAddress;

beforeAll(async () => {
  broadcasterA = await AztecAddress.random();
});

type FakeTx = { operations: BroadcastL1Operation[] };
type Reads = Record<string, bigint | boolean | Error>;
type FakeLog = { txHash: TxHash; blockNumber: number; blockTimestamp: bigint };

describe('updateTrackedOperations', () => {
  it('opens a row per swap or bridge escrow broadcast and ignores other operations', async () => {
    const swapEscrow = escrowOf(FACTORY, swapCall(1));
    const bridgeEscrow = escrowOf(BRIDGE_FACTORY, bridgeCall(2));
    const swap = broadcast(103, NOW - 600, [escrowOperation(FACTORY, swapCall(1)), sweepOf(ESCROW_C)]);
    const bridge = broadcast(105, NOW - 60, [escrowOperation(BRIDGE_FACTORY, bridgeCall(2))]);
    const node = fakeNode({ logs: [swap.log, bridge.log], txs: { [swap.hash]: swap.tx, [bridge.hash]: bridge.tx } });
    const store = memoryStore();

    const { value: stats, failures } = await run({ node, store, balances: { [swapEscrow]: TIP + 1n } });

    expect(failures).toEqual([]);
    expect(stats.get('v1')).toEqual(IDLE);
    expect(store.state.rows).toEqual([
      {
        label: 'v1',
        kind: 'swap',
        target: FACTORY,
        calldata: swapCall(1),
        recipient: swapEscrow,
        token: TOKEN,
        threshold: TIP.toString(),
        l2TxHash: swap.hash,
        broadcastAt: NOW - 600,
        firstSeen: NOW,
        fundedAt: NOW,
      },
      {
        label: 'v1',
        kind: 'bridge',
        target: BRIDGE_FACTORY,
        calldata: bridgeCall(2),
        recipient: bridgeEscrow,
        token: TOKEN,
        threshold: TIP.toString(),
        l2TxHash: bridge.hash,
        broadcastAt: NOW - 60,
        firstSeen: NOW,
      },
    ]);
    expect(store.state.cursorByBroadcaster).toEqual({ [broadcasterA.toString()]: PROVEN });
    expect(store.state.processedTxs).toEqual({ [processed(swap.hash)]: 103, [processed(bridge.hash)]: 105 });
  });

  it('ignores an escrow operation that targets no factory of the entry, funds an address the factory does not predict, watches another token, or pays out in another token', async () => {
    const otherToken = escrowOperation(FACTORY, swapCall(5));
    const otherPayout = escrowOperation(FACTORY, swapCall(6));
    const spoofs = broadcast(103, NOW - 600, [
      escrowOperation(FOREIGN_FACTORY, swapCall(1)),
      escrowOperation(FACTORY, swapCall(2), ESCROW_A),
      escrowOperation(BRIDGE_FACTORY, swapCall(3)),
      escrowOperation(FACTORY, bridgeCall(4)),
      {
        ...otherToken,
        condition: L1OperationCondition.balance(EthAddress.fromString(ESCROW_D), otherToken.condition.recipient),
      },
      { ...otherPayout, payoutToken: EthAddress.fromString(ESCROW_D) },
    ]);
    const node = fakeNode({ logs: [spoofs.log], txs: { [spoofs.hash]: spoofs.tx } });
    const store = memoryStore();

    const { failures } = await run({ node, store, balances: { [ESCROW_A]: 10n ** 24n } });

    expect(failures).toEqual([]);
    expect(store.state.rows).toEqual([]);
    expect(store.state.processedTxs).toEqual({ [processed(spoofs.hash)]: 103 });
  });

  it('skips an escrow operation whose relayer tip does not decode', async () => {
    const truncated = slice(swapCall(1), 0, 40);
    const skipped = broadcast(103, NOW - 600, [escrowOperation(FACTORY, truncated)]);
    const node = fakeNode({ logs: [skipped.log], txs: { [skipped.hash]: skipped.tx } });
    const store = memoryStore();

    const { failures } = await run({ node, store, balances: {} });

    expect(failures).toEqual([]);
    expect(store.state.rows).toEqual([]);
  });

  it('seeds a new state from the lookback below the proven tip', async () => {
    const inside = broadcast(PROVEN - 20, NOW - 600, [escrowOperation(FACTORY, swapCall(1))]);
    const outside = broadcast(PROVEN - 21, NOW - 700, [escrowOperation(FACTORY, swapCall(2))]);
    const node = fakeNode({
      logs: [outside.log, inside.log],
      txs: { [inside.hash]: inside.tx, [outside.hash]: outside.tx },
    });
    const store = memoryStore();

    await run({ node, store, balances: {}, config: { ...CONFIG, lookbackBlocks: 21 } });

    expect(store.state.rows.map(r => r.l2TxHash)).toEqual([inside.hash]);
    expect(store.state.cursorByBroadcaster).toEqual({ [broadcasterA.toString()]: PROVEN });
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
    expect(stats.get('v1')).toEqual({ ...IDLE, unexecuted: 2, oldestUnexecutedAgeSeconds: 4_000 });
    expect(store.state.rows.map(r => [r.recipient, r.fundedAt])).toEqual([
      [ESCROW_A, NOW - 4_000],
      [ESCROW_B, NOW - 2_000],
      [ESCROW_C, NOW - 60],
      [ESCROW_D, NOW],
    ]);
  });

  it('counts a stuck escrow only if it would run, and drops one that reverts after the row TTL', async () => {
    const outage = new Error('rpc down');
    const store = memoryStore({
      rows: [
        { ...row(ESCROW_A), calldata: REVERTS, fundedAt: NOW - 4_000 },
        { ...row(ESCROW_B), calldata: REVERTS, fundedAt: NOW - CONFIG.rowTtlSeconds - 1 },
        { ...row(ESCROW_C), calldata: OUTAGE, fundedAt: NOW - 4_000, simulation: 'runs' },
      ],
    });

    const { value: stats, failures } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [ESCROW_A]: 100n, [ESCROW_B]: 100n, [ESCROW_C]: 100n },
      simulations: { [REVERTS]: portalRevert('OxidePortal__NotFrozen'), [OUTAGE]: outage },
    });

    expect(failures).toEqual([{ label: 'v1', error: outage }]);
    expect(stats.get('v1')).toEqual({ ...IDLE, unexecuted: 1, oldestUnexecutedAgeSeconds: 4_000 });
    expect(store.state.rows.map(r => [r.recipient, r.simulation])).toEqual([
      [ESCROW_A, 'OxidePortal__NotFrozen'],
      [ESCROW_C, 'runs'],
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

    expect(stats.get('v1')).toEqual(IDLE);
    expect(store.state.rows.map(r => r.recipient)).toEqual([ESCROW_C]);
  });

  it('drops an unfunded escrow after the row TTL', async () => {
    const store = memoryStore({
      rows: [{ ...row(ESCROW_A), firstSeen: NOW - CONFIG.rowTtlSeconds - 1 }, row(ESCROW_B)],
    });

    await run({ node: fakeNode({ logs: [], txs: {} }), store, balances: {} });

    expect(store.state.rows.map(r => r.recipient)).toEqual([ESCROW_B]);
  });

  it('drops a row whose balance read fails for longer than the row TTL', async () => {
    const failure = new Error('balance read failed');
    const store = memoryStore({
      rows: [
        { ...row(ESCROW_A), fundedAt: NOW - 4_000, failingSince: NOW - CONFIG.rowTtlSeconds - 1 },
        { ...row(ESCROW_B), failingSince: NOW - 60 },
        { ...row(ESCROW_C), failingSince: NOW - CONFIG.rowTtlSeconds - 1 },
      ],
    });

    const { failures } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [ESCROW_A]: failure, [ESCROW_B]: failure, [ESCROW_C]: TIP },
    });

    expect(failures).toEqual([
      { label: 'v1', error: failure },
      { label: 'v1', error: failure },
    ]);
    expect(store.state.rows.map(r => [r.recipient, r.failingSince])).toEqual([
      [ESCROW_B, NOW - 60],
      [ESCROW_C, undefined],
    ]);
  });

  it('keeps a row whose balance read fails and reports the label', async () => {
    const failure = new Error('balance read failed');
    const store = memoryStore({ rows: [{ ...row(ESCROW_A), fundedAt: NOW - 4_000, simulation: 'runs' }] });

    const { value: stats, failures } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [ESCROW_A]: failure },
    });

    expect(failures).toEqual([{ label: 'v1', error: failure }]);
    expect(stats.get('v1')).toEqual({ ...IDLE, unexecuted: 1, oldestUnexecutedAgeSeconds: 4_000 });
    expect(store.state.rows).toHaveLength(1);
    expect(store.state.rows[0].failingSince).toBe(NOW);
  });

  it('counts a stuck escrow only if its relayer tip covers the gas cost at current fees', async () => {
    const store = memoryStore({
      rows: [
        { ...row(ESCROW_A), fundedAt: NOW - 4_000 },
        { ...row(ESCROW_B), threshold: (10n ** 18n).toString(), fundedAt: NOW - 3_000 },
      ],
    });

    const { value: stats } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [ESCROW_A]: 100n, [ESCROW_B]: 10n ** 19n },
      usdPerEth: USD_PER_ETH,
    });

    expect(stats.get('v1')).toEqual({ ...IDLE, unexecuted: 1, oldestUnexecutedAgeSeconds: 3_000 });
    expect(store.state.rows.map(r => [r.recipient, r.simulation])).toEqual([
      [ESCROW_A, 'tip below gas cost'],
      [ESCROW_B, 'runs'],
    ]);
  });

  it('does not count a stuck escrow with a zero relayer tip when no price is available', async () => {
    const store = memoryStore({
      rows: [
        { ...row(ESCROW_A), threshold: '0', fundedAt: NOW - 4_000 },
        { ...row(ESCROW_B), fundedAt: NOW - 3_000 },
      ],
    });

    const { value: stats } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [ESCROW_A]: 100n, [ESCROW_B]: 100n },
    });

    expect(stats.get('v1')).toEqual({ ...IDLE, unexecuted: 1, oldestUnexecutedAgeSeconds: 3_000 });
    expect(store.state.rows.map(r => [r.recipient, r.simulation])).toEqual([
      [ESCROW_A, 'tip below gas cost'],
      [ESCROW_B, 'runs'],
    ]);
  });

  it('reads no price for an entry without a deposit subsidy', async () => {
    const store = memoryStore({ rows: [{ ...row(ESCROW_A), fundedAt: NOW - 4_000 }] });

    const { value: stats, client } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [ESCROW_A]: 100n },
      usdPerEth: USD_PER_ETH,
      entryOverrides: { depositSubsidy: ZERO_ADDRESS },
    });

    expect(stats.get('v1')).toEqual({ ...IDLE, unexecuted: 1, oldestUnexecutedAgeSeconds: 4_000 });
    expect(client.priceReads).toBe(0);
  });

  it('drops a funded escrow that runs after the row TTL', async () => {
    const store = memoryStore({ rows: [{ ...row(ESCROW_A), fundedAt: NOW - CONFIG.rowTtlSeconds - 1 }] });

    const { value: stats } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [ESCROW_A]: 100n },
    });

    expect(stats.get('v1')).toEqual(IDLE);
    expect(store.state.rows).toEqual([]);
  });

  it('skips an operation that fails in tracking and an escrow with args above the clone limit, and marks the tx processed', async () => {
    const junk = {
      ...escrowOperation(FACTORY, swapCall(1)),
      target: {
        toString: () => {
          throw new Error('junk');
        },
      },
    } as unknown as BroadcastL1Operation;
    const huge = escrowOperation(FACTORY, `${swapCall(2)}${'00'.repeat(128 * 1024)}` as Hex, ESCROW_A);
    const first = broadcast(103, NOW - 600, [junk, huge, escrowOperation(FACTORY, swapCall(3))]);
    const node = fakeNode({ logs: [first.log], txs: { [first.hash]: first.tx } });
    const store = memoryStore();

    const { failures } = await run({ node, store, balances: {} });

    expect(failures).toEqual([]);
    expect(store.state.rows.map(r => r.recipient)).toEqual([escrowOf(FACTORY, swapCall(3))]);
    expect(store.state.processedTxs).toEqual({ [processed(first.hash)]: 103 });
  });

  it('stops the scan at the scan deadline and saves the progress', async () => {
    const deadline = { expired: false, stopScan: false };
    const first = broadcast(93, NOW - 600, [escrowOperation(FACTORY, swapCall(1))]);
    const second = broadcast(95, NOW - 60, [escrowOperation(FACTORY, swapCall(2))]);
    const node = fakeNode({ logs: [first.log, second.log], txs: { [first.hash]: first.tx, [second.hash]: second.tx } });
    const store = memoryStore();

    await run({
      node,
      store,
      balances: {},
      deadline,
      config: { ...CONFIG, lookbackBlocks: 10 },
      extract: tx => {
        deadline.stopScan = true;
        return Promise.resolve((tx as unknown as FakeTx).operations);
      },
    });

    expect(store.state.rows.map(r => r.l2TxHash)).toEqual([first.hash]);
    expect(store.state.processedTxs).toEqual({});
    expect(store.state.cursorByBroadcaster).toEqual({ [broadcasterA.toString()]: 94 });
  });

  it('caps the rows of a label and keeps the rows that run first', async () => {
    const reverting = Array.from({ length: 100 }, (_, index) => ({
      ...row(numbered(index)),
      calldata: REVERTS,
      fundedAt: NOW - 4_000,
    }));
    const store = memoryStore({
      rows: [...reverting, { ...row(ESCROW_A), fundedAt: NOW - 4_000, firstSeen: NOW - 6_000 }],
    });
    const balances = Object.fromEntries([...reverting, row(ESCROW_A)].map(r => [r.recipient, 100n]));

    const { value: stats } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances,
      simulations: { [REVERTS]: portalRevert('OxidePortal__NotFrozen') },
    });

    expect(store.state.rows).toHaveLength(100);
    expect(store.state.rows.map(r => r.recipient)).toContain(ESCROW_A);
    expect(stats.get('v1')).toEqual({ ...IDLE, unexecuted: 1, oldestUnexecutedAgeSeconds: 4_000, capped: 1 });
  });

  it('caps the rows of a label and keeps the newest unfunded rows', async () => {
    const unfunded = Array.from({ length: 100 }, (_, index) => ({
      ...row(numbered(index)),
      firstSeen: NOW - 1_000 + index,
    }));
    const store = memoryStore({ rows: [...unfunded, { ...row(ESCROW_A), firstSeen: NOW }] });

    const { value: stats } = await run({ node: fakeNode({ logs: [], txs: {} }), store, balances: {} });

    expect(store.state.rows).toHaveLength(100);
    expect(store.state.rows.map(r => r.recipient)).not.toContain(unfunded[0].recipient);
    expect(store.state.rows.map(r => r.recipient)).toContain(unfunded[99].recipient);
    expect(store.state.rows.map(r => r.recipient)).toContain(ESCROW_A);
    expect(stats.get('v1')?.capped).toBe(1);
  });

  it('caps the rows of a label and drops funded rows with a zero tip before unfunded rows', async () => {
    const junk = Array.from({ length: 100 }, (_, index) => ({
      ...row(numbered(index)),
      threshold: '0',
      fundedAt: NOW - 60,
    }));
    const store = memoryStore({ rows: [...junk, { ...row(ESCROW_A), firstSeen: NOW - 6_000 }] });
    const balances = Object.fromEntries(junk.map(r => [r.recipient, 1n]));

    const { value: stats } = await run({ node: fakeNode({ logs: [], txs: {} }), store, balances });

    expect(store.state.rows).toHaveLength(100);
    expect(store.state.rows.map(r => r.recipient)).toContain(ESCROW_A);
    expect(stats.get('v1')?.capped).toBe(1);
  });

  it('reports zero escrow factories when the manifest entry lists none', async () => {
    const { value: stats } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store: memoryStore(),
      balances: {},
      entryOverrides: { swapEscrowFactoryV2: undefined, cctpBridgeEscrowFactory: undefined },
    });

    expect(stats.get('v1')).toEqual({ ...IDLE, factories: 0 });
  });

  it('drops the rows of a removed label and the cursor of a removed broadcaster', async () => {
    const removed = AztecAddress.fromBigIntUnsafe(1n).toString();
    const store = memoryStore({
      cursorByBroadcaster: { [removed]: 50 },
      processedTxs: { [`${removed}:0x01`]: 120, '0x02': 120, '0x03': 90 },
      rows: [{ ...row(ESCROW_A), label: 'gone' }, { ...refundRow([NULLIFIER_A]), label: 'gone' }, row(ESCROW_B)],
    });

    await run({ node: fakeNode({ logs: [], txs: {} }), store, balances: {} });

    expect(store.state.rows.map(r => r.recipient)).toEqual([ESCROW_B]);
    expect(store.state.cursorByBroadcaster).toEqual({ [broadcasterA.toString()]: PROVEN });
    expect(store.state.processedTxs).toEqual({ '0x02': 120 });
  });

  it('does not save the state after the check deadline passes', async () => {
    const store = memoryStore({ rows: [{ ...row(ESCROW_A), firstSeen: NOW - CONFIG.rowTtlSeconds - 1 }] });

    await expect(
      run({ node: fakeNode({ logs: [], txs: {} }), store, balances: {}, deadline: { expired: true, stopScan: false } }),
    ).rejects.toThrow('check deadline passed before save');

    expect(store.state.rows.map(r => r.recipient)).toEqual([ESCROW_A]);
  });

  it('counts a broadcast refund that would run as pending, and drops it once any nullifier is spent', async () => {
    const refund = broadcast(103, NOW - 4_000, [refundOf(PORTAL, [NULLIFIER_A, NULLIFIER_B])]);
    const node = fakeNode({ logs: [refund.log], txs: { [refund.hash]: refund.tx } });
    const store = memoryStore();

    const first = await run({ node, store, balances: {} });

    expect(first.failures).toEqual([]);
    expect(first.value.get('v1')).toEqual({ ...IDLE, refundPending: 1, refundPendingOldestAgeSeconds: 4_000 });
    expect(store.state.rows).toEqual([
      expect.objectContaining({
        label: 'v1',
        kind: 'refund',
        recipient: PORTAL,
        nullifiers: [NULLIFIER_A, NULLIFIER_B],
        calldata: refundCalldata([NULLIFIER_A, NULLIFIER_B]),
        simulation: 'runs',
      }),
    ]);

    const second = await run({ node, store, balances: { [NULLIFIER_B]: true } });

    expect(second.value.get('v1')).toEqual(IDLE);
    expect(store.state.rows).toEqual([]);
    expect(second.client.calls).toEqual([]);
  });

  it('tracks a single-deposit refund of a portal from before batched refunds by its nullifier', async () => {
    const refund = broadcast(103, NOW - 4_000, [legacyRefundOf(PORTAL, NULLIFIER_A)]);
    const node = fakeNode({ logs: [refund.log], txs: { [refund.hash]: refund.tx } });
    const store = memoryStore();

    const first = await run({ node, store, balances: {} });

    expect(first.value.get('v1')).toEqual({ ...IDLE, refundPending: 1, refundPendingOldestAgeSeconds: 4_000 });
    expect(store.state.rows).toEqual([
      expect.objectContaining({
        kind: 'refund',
        recipient: PORTAL,
        nullifiers: [NULLIFIER_A],
        calldata: legacyRefundCalldata(NULLIFIER_A),
      }),
    ]);

    await run({ node, store, balances: { [NULLIFIER_A]: true } });

    expect(store.state.rows).toEqual([]);
  });

  it('does not simulate again a single-deposit refund of an older portal that reverts with a bad proof', async () => {
    const error = 'OxidePortal__InvalidFrozenDepositRefundProof';
    const store = memoryStore({
      rows: [{ ...refundRow([NULLIFIER_A]), calldata: legacyRefundCalldata(NULLIFIER_A) }],
    });
    const node = fakeNode({ logs: [], txs: {} });
    const simulations = {
      [NULLIFIER_A]: new RawContractError({
        data: encodeErrorResult({ abi: LegacyFrozenDepositRefundAbi, errorName: error }),
      }),
    };

    const first = await run({ node, store, balances: {}, simulations });
    const second = await run({ node, store, balances: {}, simulations });

    expect(first.client.calls).toHaveLength(1);
    expect(second.client.calls).toEqual([]);
    expect(store.state.rows.map(r => r.simulation)).toEqual([error]);
  });

  it('drops a refund whose simulation reverts because a nullifier is already spent', async () => {
    const store = memoryStore({ rows: [refundRow([NULLIFIER_A])] });

    const { value: stats } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: {},
      simulations: { [NULLIFIER_A]: portalRevert('OxidePortal__RefundNullifierAlreadySpent', [NULLIFIER_A]) },
    });

    expect(stats.get('v1')).toEqual(IDLE);
    expect(store.state.rows).toEqual([]);
  });

  it('keeps a refund that reverts for another reason without counting it, until the row TTL', async () => {
    const store = memoryStore({
      rows: [refundRow([NULLIFIER_A]), { ...refundRow([NULLIFIER_B]), firstSeen: NOW - CONFIG.rowTtlSeconds - 1 }],
    });

    const { value: stats, client } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: {},
      simulations: {
        [NULLIFIER_A]: portalRevert('OxidePortal__InvalidWithdrawalExecutor'),
        [NULLIFIER_B]: portalRevert('OxidePortal__InvalidWithdrawalExecutor'),
      },
    });

    expect(stats.get('v1')).toEqual(IDLE);
    expect(store.state.rows.map(r => [r.nullifiers, r.simulation])).toEqual([
      [[NULLIFIER_A], 'OxidePortal__InvalidWithdrawalExecutor'],
    ]);
    expect(client.calls).toEqual([
      { account: SENDER, to: PORTAL, data: refundCalldata([NULLIFIER_A]) },
      { account: SENDER, to: PORTAL, data: refundCalldata([NULLIFIER_B]) },
    ]);
  });

  it('keeps a refund whose simulation fails without a revert and reports the label', async () => {
    const failure = new Error('rpc down');
    const store = memoryStore({ rows: [{ ...refundRow([NULLIFIER_A]), simulation: 'runs' }] });

    const { value: stats, failures } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: {},
      simulations: { [NULLIFIER_A]: failure },
    });

    expect(failures).toEqual([{ label: 'v1', error: failure }]);
    expect(stats.get('v1')).toEqual({ ...IDLE, refundPending: 1, refundPendingOldestAgeSeconds: 5_000 });
    expect(store.state.rows[0].failingSince).toBe(NOW);
  });

  it('labels a refund with the entry of its target portal, across all manifest entries', async () => {
    const refund = broadcast(103, NOW - 4_000, [
      refundOf(OLD_PORTAL, [NULLIFIER_A]),
      refundOf('0x0000000000000000000000000000000000000999', [NULLIFIER_B]),
    ]);
    const node = fakeNode({ logs: [refund.log], txs: { [refund.hash]: refund.tx } });
    const store = memoryStore();
    const manifest = [entry({ l2Broadcaster: broadcasterA.toString() }), entry({ label: 'v0', portal: OLD_PORTAL })];

    const { value: stats } = await run({ node, store, balances: {}, manifest });

    expect(store.state.rows.map(r => [r.label, r.recipient])).toEqual([['v0', OLD_PORTAL]]);
    expect(stats.get('v0')).toEqual({ ...IDLE, factories: 0, refundPending: 1, refundPendingOldestAgeSeconds: 4_000 });
    expect(stats.get('v1')).toEqual({ ...IDLE, factories: 0 });
  });

  it('labels a refund through a migration subsidy with the destination entry, and reads its source portal', async () => {
    const subsidy = '0x0000000000000000000000000000000000000301' as Address;
    const refund = broadcast(103, NOW - 4_000, [refundOf(subsidy, [NULLIFIER_A])]);
    const node = fakeNode({ logs: [refund.log], txs: { [refund.hash]: refund.tx } });
    const store = memoryStore();
    const manifest = [
      entry({
        l2Broadcaster: broadcasterA.toString(),
        bridgeId: 'brg-v1',
        features: {
          'fea-mig': {
            project: 'migration',
            bridges: { destination: 'brg-v1' },
            contracts: { migrationExecutor: MIGRATION_EXECUTOR, migrationExecutorSubsidy: subsidy },
            variables: { sourcePortal: OLD_PORTAL, payoutToken: TOKEN },
          },
        },
      }),
    ];

    const { value: stats } = await run({ node, store, balances: {}, manifest });

    expect(store.state.rows.map(r => [r.label, r.target, r.recipient])).toEqual([['v1', OLD_PORTAL, OLD_PORTAL]]);
    expect(stats.get('v1')).toEqual({ ...IDLE, factories: 0, refundPending: 1, refundPendingOldestAgeSeconds: 4_000 });
  });

  it('counts a fresh refund as pending, and simulates it again only after the resimulate interval', async () => {
    const store = memoryStore({ rows: [{ ...refundRow([NULLIFIER_A]), broadcastAt: NOW - 60 }] });
    const node = fakeNode({ logs: [], txs: {} });

    const first = await run({ node, store, balances: {} });
    const second = await run({ node, store, balances: {} });

    expect(first.client.calls).toHaveLength(1);
    expect(second.client.calls).toEqual([]);
    expect(second.value.get('v1')).toEqual({ ...IDLE, refundPending: 1, refundPendingOldestAgeSeconds: 60 });
    expect(store.state.rows.map(r => r.simulation)).toEqual(['runs']);
  });

  it('does not simulate again a refund that reverts with a bad proof, and drops it once a nullifier is spent', async () => {
    const error = 'OxidePortal__InvalidFrozenNotesRefundProof';
    const store = memoryStore({ rows: [refundRow([NULLIFIER_A])] });
    const node = fakeNode({ logs: [], txs: {} });
    const simulations = { [NULLIFIER_A]: portalRevert(error) };

    const first = await run({ node, store, balances: {}, simulations });
    const second = await run({ node, store, balances: {}, simulations });

    expect(first.client.calls).toHaveLength(1);
    expect(second.client.calls).toEqual([]);
    expect(second.value.get('v1')).toEqual(IDLE);
    expect(store.state.rows.map(r => r.simulation)).toEqual([error]);

    await run({ node, store, balances: { [NULLIFIER_A]: true } });

    expect(store.state.rows).toEqual([]);
  });

  it('simulates again a refund that reverts because the portal is not frozen, and counts it once it runs', async () => {
    const store = memoryStore({ rows: [refundRow([NULLIFIER_A])] });
    const node = fakeNode({ logs: [], txs: {} });
    const simulations = { [NULLIFIER_A]: portalRevert('OxidePortal__NotFrozen') };

    const first = await run({ node, store, balances: {}, simulations });
    const second = await run({ node, store, balances: {} });

    expect(first.value.get('v1')).toEqual(IDLE);
    expect(second.client.calls).toHaveLength(1);
    expect(second.value.get('v1')).toEqual({ ...IDLE, refundPending: 1, refundPendingOldestAgeSeconds: 5_000 });
    expect(store.state.rows.map(r => r.simulation)).toEqual(['runs']);
  });

  it.each(['OxidePortal__UnregisteredTEE', 'Caps__TxLimitSurpassed', 'Caps__GlobalLimitSurpassed'])(
    'counts a refund that reverts with %s as pending, and simulates it again',
    async error => {
      const store = memoryStore({ rows: [refundRow([NULLIFIER_A])] });
      const node = fakeNode({ logs: [], txs: {} });
      const simulations = { [NULLIFIER_A]: portalRevert(error) };

      const first = await run({ node, store, balances: {}, simulations });
      const second = await run({ node, store, balances: {}, simulations });

      expect(first.value.get('v1')).toEqual({ ...IDLE, refundPending: 1, refundPendingOldestAgeSeconds: 5_000 });
      expect(second.client.calls).toHaveLength(1);
      expect(store.state.rows.map(r => r.simulation)).toEqual([error]);
    },
  );

  it('keeps a corrected refund for the same nullifiers as a new refund', async () => {
    const store = memoryStore({
      rows: [{ ...refundRow([NULLIFIER_A]), simulation: 'OxidePortal__InvalidWithdrawalExecutor' }],
    });
    const corrected = broadcast(103, NOW - 4_000, [refundOf(PORTAL, [NULLIFIER_A], 2n)]);
    const node = fakeNode({ logs: [corrected.log], txs: { [corrected.hash]: corrected.tx } });

    const { value: stats } = await run({ node, store, balances: {} });

    expect(store.state.rows.map(r => r.calldata)).toEqual([
      refundCalldata([NULLIFIER_A]),
      refundCalldata([NULLIFIER_A], 2n),
    ]);
    expect(stats.get('v1')).toEqual({ ...IDLE, refundPending: 2, refundPendingOldestAgeSeconds: 5_000 });
  });

  it('caps the refund rows of a label after it drops done and reverting refunds, then drops the newest', async () => {
    const full = Array.from({ length: 100 }, (_, index) =>
      refundRow([index === 0 ? NULLIFIER_REVERTS : nonceOf(index + 1)]),
    );
    const scans = [NULLIFIER_A, NULLIFIER_B, NULLIFIER_C].map((nullifier, index) =>
      broadcast(103 + index, NOW - 600, [refundOf(PORTAL, [nullifier])]),
    );
    const node = fakeNode({
      logs: scans.map(scan => scan.log),
      txs: Object.fromEntries(scans.map(scan => [scan.hash, scan.tx])),
    });
    const store = memoryStore({ rows: full });

    await run({
      node,
      store,
      balances: { [nonceOf(2)]: true },
      simulations: { [NULLIFIER_REVERTS]: portalRevert('OxidePortal__NotFrozen') },
    });

    const kept = store.state.rows.map(r => r.nullifiers![0]);
    expect(kept).toHaveLength(100);
    expect(kept).toEqual(expect.arrayContaining([NULLIFIER_A, NULLIFIER_B]));
    expect(kept).not.toEqual(expect.arrayContaining([NULLIFIER_C]));
    expect(kept).not.toEqual(expect.arrayContaining([NULLIFIER_REVERTS]));
  });

  it('simulates new refunds, counts the one that runs, and keeps it over junk when it caps the rows', async () => {
    const junk = Array.from({ length: 100 }, (_, index) => ({
      ...refundRow([nonceOf(index + 1)]),
      calldata: refundCalldata([NULLIFIER_REVERTS]),
      broadcastAt: NOW - 1_200 - index,
      firstSeen: NOW - 1_200 - index,
    }));
    const refund = broadcast(103, NOW - 600, [refundOf(PORTAL, [NULLIFIER_A])]);
    const node = fakeNode({ logs: [refund.log], txs: { [refund.hash]: refund.tx } });
    const store = memoryStore({ rows: junk });

    const { client, value: stats } = await run({
      node,
      store,
      balances: {},
      simulations: { [NULLIFIER_REVERTS]: portalRevert('OxidePortal__InvalidWithdrawalExecutor') },
    });

    const kept = store.state.rows.map(r => r.nullifiers![0]);
    expect(client.calls).toHaveLength(101);
    expect(stats.get('v1')).toEqual({ ...IDLE, refundPending: 1, refundPendingOldestAgeSeconds: 600 });
    expect(kept).toHaveLength(100);
    expect(kept).toContain(NULLIFIER_A);
    expect(kept).not.toContain(nonceOf(1));
  });
});

async function run(args: {
  node: ReturnType<typeof fakeNode>;
  store: ReturnType<typeof memoryStore>;
  balances: Reads;
  simulations?: Record<Hex, Error>;
  config?: typeof CONFIG;
  deadline?: Deadline;
  manifest?: Record<string, unknown>[];
  usdPerEth?: bigint;
  extract?: (tx: unknown) => Promise<BroadcastL1Operation[]>;
  entryOverrides?: Record<string, unknown>;
}) {
  const manifestEntry = entry({
    l2Broadcaster: broadcasterA.toString(),
    swapEscrowFactoryV2: FACTORY,
    cctpBridgeEscrowFactory: BRIDGE_FACTORY,
    ...args.entryOverrides,
  });
  const client = fakeClient(args.balances, args.simulations ?? {}, args.usdPerEth);
  const result = await updateTrackedOperations({
    client: client as unknown as PublicClient,
    manifest: manifestOf(args.manifest ?? [manifestEntry]),
    nodes: new Map([['v1', args.node]]),
    store: args.store,
    config: args.config ?? CONFIG,
    nowSeconds: NOW,
    extractOperations: args.extract ?? (tx => Promise.resolve((tx as unknown as FakeTx).operations)),
    deadline: args.deadline,
  });
  return { ...result, client };
}

function numbered(index: number): Address {
  return getAddress(`0x${(index + 1).toString(16).padStart(40, '0')}`);
}

function processed(l2TxHash: string): string {
  return `${broadcasterA}:${l2TxHash}`;
}

function swapCall(nonce: number): Hex {
  return encodeSwapEscrowDeploy({
    route: SwapRoute.USDC,
    recipient: ESCROW_C,
    daiForGas: 0n,
    minEthForGas: 0n,
    recoveryCommitment: RECOVERY,
    relayerTip: TIP,
    nonce: nonceOf(nonce),
  });
}

function bridgeCall(nonce: number): Hex {
  return encodeCctpBridgeEscrowDeploy({
    route: CctpBridgeRoute.Direct,
    destinationDomain: 6,
    recipient: ESCROW_C,
    minFinalityThreshold: CctpFinality.Standard,
    maxFee: 0n,
    recoveryCommitment: RECOVERY,
    relayerTip: TIP,
    nonce: nonceOf(nonce),
  });
}

function nonceOf(nonce: number): Hex {
  return `0x${nonce.toString(16).padStart(64, '0')}`;
}

function escrowOf(factory: Address, calldata: Hex): Address {
  return getAddress(predictEscrowAddressLocally(factory, slice(calldata, 4)));
}

function escrowOperation(factory: Address, calldata: Hex, escrow = escrowOf(factory, calldata)): BroadcastL1Operation {
  return {
    target: EthAddress.fromString(factory),
    payoutToken: EthAddress.fromString(TOKEN),
    calldata: Buffer.from(calldata.slice(2), 'hex'),
    condition: L1OperationCondition.balance(EthAddress.fromString(TOKEN), EthAddress.fromString(escrow)),
  };
}

function sweepOf(sipa: Address): BroadcastL1Operation {
  return buildSipaSweepOperation({
    sipa,
    sipaFactory: FACTORY,
    sweepArgs: { token: TOKEN, relayer: FACTORY, intentData: '0x', proofs: '0x' },
    payoutToken: TOKEN,
    condition: L1OperationCondition.balance(EthAddress.fromString(TOKEN), EthAddress.fromString(sipa)),
  });
}

function refundCalldata(nullifiers: Hex[], amount = 1n): Hex {
  return encodeFunctionData({
    abi: OxidePortalAbi,
    functionName: 'refundFrozenNotes',
    args: [
      {
        executor: FACTORY,
        userPayload: '0x',
        relayerPayload: '0x',
        amount,
        nullifiers,
        proof: '0x',
        teeSignature: '0x',
      },
    ],
  });
}

function refundOf(portal: Address, nullifiers: Hex[], amount = 1n): BroadcastL1Operation {
  return {
    target: EthAddress.fromString(portal),
    payoutToken: EthAddress.fromString(TOKEN),
    calldata: Buffer.from(refundCalldata(nullifiers, amount).slice(2), 'hex'),
    condition: L1OperationCondition.immediate(),
  };
}

function legacyRefundCalldata(siloedNullifier: Hex): Hex {
  return encodeFunctionData({
    abi: LegacyFrozenDepositRefundAbi,
    functionName: 'refundFrozenDeposit',
    args: [
      {
        executor: FACTORY,
        userPayload: '0x',
        relayerPayload: '0x',
        amount: 1n,
        siloedNullifier,
        proof: '0x',
        teeSignature: '0x',
      },
    ],
  });
}

function legacyRefundOf(portal: Address, siloedNullifier: Hex): BroadcastL1Operation {
  return {
    target: EthAddress.fromString(portal),
    payoutToken: EthAddress.fromString(TOKEN),
    calldata: Buffer.from(legacyRefundCalldata(siloedNullifier).slice(2), 'hex'),
    condition: L1OperationCondition.immediate(),
  };
}

function refundRow(nullifiers: Hex[]): TrackedOperationRow {
  return { ...row(PORTAL, 'refund'), target: PORTAL, threshold: '0', nullifiers, calldata: refundCalldata(nullifiers) };
}

function portalRevert(errorName: string, args: Hex[] = []): Error {
  return new RawContractError({
    data: encodeErrorResult({ abi: OxidePortalAbi, errorName, args } as Parameters<typeof encodeErrorResult>[0]),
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
    target: FACTORY,
    calldata: '0x',
    recipient,
    token: TOKEN,
    threshold: TIP.toString(),
    l2TxHash: TxHash.random().toString(),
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

type ContractCall = { functionName: string; args: readonly unknown[] };

function fakeClient(balances: Reads, simulations: Record<Hex, Error>, usdPerEth?: bigint) {
  const calls: { account: unknown; to: Address; data: Hex }[] = [];
  const feed: Record<string, unknown> = {
    PRICE_FEED: FEED,
    TOKEN_DECIMALS: 18,
    latestRoundData: [1n, usdPerEth, 0n, BigInt(NOW - 60), 1n],
    decimals: 8,
  };
  const client = {
    calls,
    priceReads: 0,
    getBlock: () => Promise.resolve({ timestamp: BigInt(NOW), baseFeePerGas: 10n ** 9n }),
    estimateMaxPriorityFeePerGas: () => Promise.resolve(10n ** 9n),
    readContract: ({ functionName }: { functionName: string }) => {
      client.priceReads += 1;
      return usdPerEth === undefined ? Promise.reject(new Error('no price feed')) : Promise.resolve(feed[functionName]);
    },
    multicall: (call: { contracts: ContractCall[]; multicallAddress: Address }) => {
      expect(call.multicallAddress).toBe(MULTICALL3_ADDRESS);
      return Promise.resolve(
        call.contracts.map(contract => {
          const unset = contract.functionName === '$isRefundNullifierSpent' ? false : 0n;
          const read = balances[contract.args[0] as Address] ?? unset;
          return read instanceof Error ? { status: 'failure', error: read } : { status: 'success', result: read };
        }),
      );
    },
    estimateGas: (call: { account: unknown; to: Address; data: Hex }) => {
      calls.push(call);
      const outcome = Object.entries(simulations).find(([nullifier]) => call.data.includes(nullifier.slice(2)));
      return outcome === undefined ? Promise.resolve(GAS) : Promise.reject(outcome[1]);
    },
  };
  return client;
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
