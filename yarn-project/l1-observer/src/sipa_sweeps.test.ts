import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { SIPAAbi } from '@oxide/l1-contracts/abis/SIPA.js';
import { MAINNET_DAI, MAINNET_USDC, MAINNET_USDT } from '@oxide/l1-contracts/deposit_tokens.js';
import { SipaIntent } from '@oxide/l1-contracts/sipa_factory.js';
import {
  MULTICALL3_ADDRESS,
  buildSipaDeployAndSweepOperation,
  buildSipaSweepOperation,
} from '@oxide/l1-contracts/sipa_sweep_operation.js';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { beforeAll, describe, expect, it } from '@jest/globals';
import {
  type Address,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  type Hex,
  type PublicClient,
  TimeoutError,
  getAddress,
  keccak256,
} from 'viem';

import type { ObserverNode } from './aztec_node.js';
import {
  type SipaSweepRow,
  type SipaSweepState,
  type SipaSweepStore,
  emptySipaSweepState,
} from './sipa_sweep_store.js';
import { updateSipaSweeps } from './sipa_sweeps.js';
import { DEPOSIT_SUBSIDY, SIPA_FACTORY, TOKEN, ZERO_ADDRESS, blockData, entry, manifestOf } from './test_helpers.js';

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
const IMPLEMENTATION = '0x7777777777777777777777777777777777777777' as Address;
const BAD_TOKEN = '0x0000000000000000000000000000000000000222' as Address;
const RECOVERY = `0x${'88'.repeat(32)}` as Hex;
const INTENT_D = `0x${'dd'.repeat(32)}` as Hex;
const PORTAL_B = '0x00000000000000000000000000000000000000bb' as Address;
const PORTAL_C = '0x00000000000000000000000000000000000000cc' as Address;
const FORWARDING_TABLE = getAddress('0x000000000000000000000000000000000000f0f0');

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

    const { value: stats, failures } = await run({ node, store, balances: { [SIPA_A]: 5n, [SIPA_B]: 5n } });

    expect(failures).toEqual([]);
    expect([...stats]).toEqual([
      [
        'v1',
        {
          open: 2,
          dust: 0,
          stranded: 0,
          unswept: 1,
          oldestUnsweptAgeSeconds: 4_000,
          metadataUnswept: 0,
          metadataOldestUnsweptAgeSeconds: 0,
        },
      ],
    ]);
    expect(store.state.rows).toEqual([
      {
        label: 'v1',
        sipa: SIPA_B,
        token: TOKEN,
        firstSeen: NOW - 4_000,
        l2TxHash: old.hash,
        depositFee: '2',
        status: 'sweepable',
      },
      {
        label: 'v1',
        sipa: SIPA_A,
        token: TOKEN,
        firstSeen: NOW - 60,
        l2TxHash: young.hash,
        depositFee: '2',
        status: 'sweepable',
      },
    ]);
    expect(store.state.cursorByBroadcaster).toEqual({ [broadcasterA.toString()]: PROVEN });
    expect(store.state.processedTxs).toEqual({
      [`${broadcasterA}:${old.hash}`]: 103,
      [`${broadcasterA}:${young.hash}`]: 105,
    });
    expect(node.queries).toEqual([{ fromBlock: PROVEN + 1, toBlock: HEAD + 1, contract: broadcasterA.toString() }]);
  });

  it('settles the rows: zero closes, dust waits, a sweepable row outlives the TTL, dust and unfunded rows do not', async () => {
    const stale = NOW - CONFIG.rowTtlSeconds - 1;
    const store = memoryStore({
      rows: [
        row(SIPA_A, NOW - 60),
        row(SIPA_B, stale),
        { ...row(SIPA_C, stale), depositFee: '10' },
        { ...row(SIPA_D, stale), status: 'unfunded' },
        { ...row(SIPA_E, NOW - 60), status: 'unfunded' },
        { ...row(SIPA_F, NOW - 4_000), depositFee: '10' },
      ],
    });

    const { value: stats, failures } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [SIPA_A]: 0n, [SIPA_B]: 5n, [SIPA_C]: 10n, [SIPA_F]: 10n },
    });

    expect(failures).toEqual([]);
    expect(store.state.rows.map(r => r.sipa)).toEqual([SIPA_B, SIPA_E, SIPA_F]);
    expect(stats.get('v1')).toEqual({
      open: 2,
      dust: 1,
      stranded: 0,
      unswept: 1,
      oldestUnsweptAgeSeconds: CONFIG.rowTtlSeconds + 1,
      metadataUnswept: 0,
      metadataOldestUnsweptAgeSeconds: 0,
    });
  });

  it('keeps a row whose balance read fails with its last status, even past the TTL, and still counts the label', async () => {
    const failure = new Error('balance read failed');
    const store = memoryStore({
      rows: [
        { ...row(SIPA_A, NOW - CONFIG.rowTtlSeconds - 1), status: 'dust' },
        row(SIPA_B, NOW - 4_000),
        row(SIPA_C, NOW - 4_000),
      ],
    });

    const { value: stats, failures } = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [SIPA_A]: failure, [SIPA_B]: failure, [SIPA_C]: 5n },
    });

    expect(store.state.rows.map(r => [r.sipa, r.status])).toEqual([
      [SIPA_A, 'dust'],
      [SIPA_B, 'sweepable'],
      [SIPA_C, 'sweepable'],
    ]);
    expect(stats.get('v1')).toEqual({
      open: 3,
      dust: 1,
      stranded: 0,
      unswept: 2,
      oldestUnsweptAgeSeconds: 4_000,
      metadataUnswept: 0,
      metadataOldestUnsweptAgeSeconds: 0,
    });
    expect(failures).toEqual([
      { label: 'v1', error: failure },
      { label: 'v1', error: failure },
    ]);
  });

  it('reads the balances in sequential multicalls of at most 500 calls', async () => {
    const sipas = Array.from({ length: 1_001 }, (_, index) =>
      getAddress(`0x${(index + 1).toString(16).padStart(40, '0')}`),
    );
    const store = memoryStore({ rows: sipas.map(sipa => ({ ...row(sipa, NOW - 60), status: 'unfunded' as const })) });

    const { client, failures } = await run({ node: fakeNode({ logs: [], txs: {} }), store, balances: {} });

    expect(failures).toEqual([]);
    expect(client.multicallSizes).toEqual([500, 500, 1]);
    expect(store.state.rows).toHaveLength(1_001);
  });

  it('counts a funded SIPA that is swept and not resweepable as stranded, not unswept, and drops it after the TTL', async () => {
    const store = memoryStore({
      rows: [row(SIPA_A, NOW - 4_000), row(SIPA_B, NOW - 4_000), { ...row(SIPA_C, NOW - 4_000), status: 'unfunded' }],
    });
    const sipas = {
      [SIPA_A]: { swept: true, resweepable: false },
      [SIPA_B]: { swept: true, resweepable: true },
      [SIPA_C]: { swept: true, resweepable: false },
    };

    const first = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [SIPA_A]: 5n, [SIPA_B]: 5n, [SIPA_C]: 5n },
      sipas,
    });

    expect(store.state.rows.map(r => [r.sipa, r.status, r.firstSeen])).toEqual([
      [SIPA_A, 'stranded', NOW - 4_000],
      [SIPA_B, 'sweepable', NOW - 4_000],
      [SIPA_C, 'stranded', NOW],
    ]);
    expect(first.value.get('v1')).toEqual({
      open: 3,
      dust: 0,
      stranded: 2,
      unswept: 1,
      oldestUnsweptAgeSeconds: 4_000,
      metadataUnswept: 0,
      metadataOldestUnsweptAgeSeconds: 0,
    });
    expect(first.client.strandedReads).toEqual([SIPA_A, SIPA_B, SIPA_C]);

    const later = await run({
      node: fakeNode({ logs: [], txs: {} }),
      store,
      balances: { [SIPA_A]: 5n, [SIPA_B]: 0n, [SIPA_C]: 5n },
      nowSeconds: NOW + CONFIG.rowTtlSeconds - 3_000,
    });

    expect(store.state.rows.map(r => [r.sipa, r.status])).toEqual([[SIPA_C, 'stranded']]);
    expect(later.value.get('v1')).toEqual({
      open: 1,
      dust: 0,
      stranded: 1,
      unswept: 0,
      oldestUnsweptAgeSeconds: 0,
      metadataUnswept: 0,
      metadataOldestUnsweptAgeSeconds: 0,
    });
    expect(later.client.strandedReads).toEqual([]);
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

    expect(store.state.rows.map(r => [r.sipa, r.token])).toEqual([
      [SIPA_B, TOKEN],
      [SIPA_D, TOKEN],
    ]);
    expect(client.feeReads).toEqual([FORWARDING_TABLE, FORWARDING_TABLE]);
  });

  it('opens a row for a subsidized deploy-and-sweep of an entry, with the SIPA the deposit subsidy derives', async () => {
    const tx = broadcast(105, NOW - 60, [
      subsidizedDeployAndSweepOf(DEPOSIT_SUBSIDY, SipaIntent.Deposit),
      subsidizedDeployAndSweepOf(EXECUTOR, SipaIntent.Deposit),
      subsidizedDeployAndSweepOf(DEPOSIT_SUBSIDY, SipaIntent.Registration),
    ]);
    const store = memoryStore();

    const { client } = await run({
      node: fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } }),
      store,
      balances: { [SIPA_E]: 1n },
      predicted: { [keccak256('0x')]: SIPA_E },
    });

    expect(store.state.rows.map(r => [r.sipa, r.token])).toEqual([[SIPA_E, TOKEN]]);
    expect(client.feeReads).toEqual([FORWARDING_TABLE]);
  });

  it('records the intent of a subsidized deploy-and-sweep and counts unswept UpdateMetadata SIPAs from the funding', async () => {
    const funding = L1OperationCondition.balance(EthAddress.fromString(TOKEN), EthAddress.fromString(SIPA_E));
    const tx = broadcast(105, NOW - 7_200, [
      subsidizedDeployAndSweepOf(DEPOSIT_SUBSIDY, SipaIntent.UpdateMetadata, funding),
    ]);
    const node = fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } });
    const store = memoryStore({ rows: [row(SIPA_A, NOW - 4_000)] });
    const predicted = { [keccak256('0x')]: SIPA_E };

    const waiting = await run({ node, store, predicted, balances: { [SIPA_A]: 5n } });
    expect(store.state.rows[1]).toMatchObject({ sipa: SIPA_E, intent: SipaIntent.UpdateMetadata, status: 'unfunded' });
    expect(waiting.value.get('v1')).toMatchObject({ unswept: 1, metadataUnswept: 0 });

    const balances = { [SIPA_A]: 5n, [SIPA_E]: 5n };
    const funded = await run({ node, store, predicted, balances, nowSeconds: NOW + 100 });
    expect(funded.value.get('v1')).toMatchObject({ unswept: 1, metadataUnswept: 0 });

    const stuck = await run({ node, store, predicted, balances, nowSeconds: NOW + 4_100 });
    expect(stuck.value.get('v1')).toEqual({
      open: 2,
      dust: 0,
      stranded: 0,
      unswept: 2,
      oldestUnsweptAgeSeconds: 8_100,
      metadataUnswept: 1,
      metadataOldestUnsweptAgeSeconds: 4_000,
    });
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
      {
        label: 'v1',
        sipa: SIPA_A,
        token: TOKEN,
        firstSeen: NOW - 60,
        l2TxHash: tx.hash,
        depositFee: '2',
        status: 'unfunded',
      },
    ]);
    expect(waiting.value.get('v1')).toEqual({
      open: 0,
      dust: 0,
      stranded: 0,
      unswept: 0,
      oldestUnsweptAgeSeconds: 0,
      metadataUnswept: 0,
      metadataOldestUnsweptAgeSeconds: 0,
    });

    const funded = await run({ node, store, balances: { [SIPA_A]: 5n }, nowSeconds: NOW + 100 });
    expect(store.state.rows).toEqual([
      {
        label: 'v1',
        sipa: SIPA_A,
        token: TOKEN,
        firstSeen: NOW + 100,
        l2TxHash: tx.hash,
        depositFee: '2',
        status: 'sweepable',
      },
    ]);
    expect(funded.value.get('v1')).toEqual({
      open: 1,
      dust: 0,
      stranded: 0,
      unswept: 0,
      oldestUnsweptAgeSeconds: 0,
      metadataUnswept: 0,
      metadataOldestUnsweptAgeSeconds: 0,
    });

    const stuck = await run({ node, store, balances: { [SIPA_A]: 5n }, nowSeconds: NOW + 4_100 });
    expect(stuck.value.get('v1')).toEqual({
      open: 1,
      dust: 0,
      stranded: 0,
      unswept: 1,
      oldestUnsweptAgeSeconds: 4_000,
      metadataUnswept: 0,
      metadataOldestUnsweptAgeSeconds: 0,
    });
  });

  it('opens one row for a balance-conditioned sweep, for the token that it names only', async () => {
    const conditional = buildSipaSweepOperation({
      ...sweepParams(SIPA_A),
      condition: L1OperationCondition.balance(EthAddress.fromString(TOKEN), EthAddress.fromString(SIPA_A)),
    });
    const tx = broadcast(105, NOW - 60, [conditional]);
    const store = memoryStore();

    await run({ node: fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } }), store, balances: {} });

    expect(store.state.rows.map(r => [r.sipa, r.token])).toEqual([[SIPA_A, TOKEN]]);
  });

  describe('sweeps of mainnet USDC and USDT', () => {
    const [dai, usdc, usdt] = [MAINNET_DAI, MAINNET_USDC, MAINNET_USDT].map(token => getAddress(token.toString()));

    async function chargesOf(args: { intent: SipaIntent; chainId: string; listed: Address[] }) {
      const tx = broadcast(105, NOW - 60, [sweepOf(SIPA_A, usdc), sweepOf(SIPA_B, usdt), sweepOf(SIPA_C, BAD_TOKEN)]);
      const store = memoryStore();
      const { failures } = await run({
        node: fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } }),
        store,
        balances: { [SIPA_A]: 5n, [SIPA_B]: 5n, [SIPA_C]: 5n },
        blessed: { [SIPA_FACTORY]: [SIPA_A, SIPA_B, SIPA_C] },
        code: [usdc, usdt, BAD_TOKEN],
        depositFee: 2n * 10n ** 18n,
        listed: args.listed,
        intent: args.intent,
        label: 'v6',
        entryOverrides: { chainId: args.chainId },
      });
      expect(failures).toEqual([]);
      return store.state.rows.map(r => [r.token, r.depositFee]);
    }

    it('charges every mainnet SIPA the DAI row in 6 decimals, even when the table lists the sent token', async () => {
      for (const intent of [
        SipaIntent.Deposit,
        SipaIntent.Registration,
        SipaIntent.UpdateMetadata,
        SipaIntent.UserOp,
      ]) {
        expect(await chargesOf({ intent, chainId: '1', listed: [dai] })).toEqual([
          [usdc, '2000000'],
          [usdt, '2000000'],
          [BAD_TOKEN, '0'],
        ]);
        expect(await chargesOf({ intent, chainId: '1', listed: [usdc] })).toEqual([
          [usdc, '0'],
          [usdt, '0'],
          [BAD_TOKEN, '0'],
        ]);
      }
    });

    it('charges a SIPA on another chain the row of the sent token', async () => {
      expect(await chargesOf({ intent: SipaIntent.Registration, chainId: '11155111', listed: [usdc] })).toEqual([
        [usdc, '2000000000000000000'],
        [usdt, '0'],
        [BAD_TOKEN, '0'],
      ]);
    });
  });

  it('adds the beneficiary fee to the sweep tip, so a balance that only covers the tip is dust', async () => {
    const tx = broadcast(105, NOW - 60, [sweepOf(SIPA_A)]);
    const store = memoryStore();

    const { value: stats } = await run({
      node: fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } }),
      store,
      balances: { [SIPA_A]: 5n },
      depositFee: 2n,
      beneficiaryFee: 3n,
    });

    expect(store.state.rows.map(r => [r.depositFee, r.status])).toEqual([['5', 'dust']]);
    expect(stats.get('v1')).toMatchObject({ dust: 1 });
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

    const { value: stats } = await updateSipaSweeps({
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

    expect(store.state.rows.map(r => [r.label, r.sipa])).toEqual([
      ['v1', SIPA_A],
      ['v3', SIPA_B],
    ]);
    expect([...stats.keys()]).toEqual(['v1', 'v3']);
    expect(node.queries.map(query => query.contract)).toEqual([broadcasterA.toString()]);
  });

  it('skips a sweep whose fee read returns no data, and marks the tx processed', async () => {
    const tx = broadcast(105, NOW - 60, [sweepOf(SIPA_B, BAD_TOKEN), sweepOf(SIPA_A)]);
    const store = memoryStore();

    const { failures } = await run({
      node: fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } }),
      store,
      balances: { [SIPA_A]: 1n },
      code: [TOKEN, BAD_TOKEN],
      junk: [BAD_TOKEN],
    });

    expect(failures).toEqual([]);
    expect(store.state.rows.map(r => [r.sipa, r.token])).toEqual([[SIPA_A, TOKEN]]);
    expect(store.state.cursorByBroadcaster).toEqual({ [broadcasterA.toString()]: PROVEN });
    expect(store.state.processedTxs).toEqual({ [`${broadcasterA}:${tx.hash}`]: 105 });
  });

  it('fails the label and keeps the tx unprocessed when a fee read times out', async () => {
    const tx = broadcast(105, NOW - 60, [sweepOf(SIPA_B, BAD_TOKEN), sweepOf(SIPA_A)]);
    const store = memoryStore();

    const { failures } = await run({
      node: fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } }),
      store,
      balances: { [SIPA_A]: 1n },
      code: [TOKEN, BAD_TOKEN],
      outage: [BAD_TOKEN],
    });

    expect(failures.map(failure => failure.label)).toEqual(['v1']);
    expect(store.state.processedTxs).toEqual({});
  });

  it('skips an entry without a SIPA factory on a shared broadcaster', async () => {
    const manifest = manifestOf([
      entry({ l2Broadcaster: broadcasterA.toString() }),
      entry({ portal: PORTAL_B, label: 'v2', sipaFactory: undefined, l2Broadcaster: broadcasterA.toString() }),
    ]);
    const tx = broadcast(105, NOW - 60, [sweepOf(SIPA_A)]);
    const node = fakeNode({ logs: [tx.log], txs: { [tx.hash]: tx.tx } });
    const store = memoryStore();

    const { value: stats, failures } = await updateSipaSweeps({
      client: fakeClient({
        balances: { [SIPA_A]: 1n },
        blessed: { [SIPA_FACTORY]: [SIPA_A] },
      }) as unknown as PublicClient,
      manifest,
      nodes: new Map([
        ['v1', node],
        ['v2', node],
      ]),
      store,
      config: CONFIG,
      nowSeconds: NOW,
      extractOperations: extract,
    });

    expect(failures).toEqual([]);
    expect(store.state.rows.map(r => [r.label, r.sipa])).toEqual([['v1', SIPA_A]]);
    expect([...stats.keys()]).toEqual(['v1']);
  });
});

async function run(args: {
  node: ReturnType<typeof fakeNode>;
  store: ReturnType<typeof memoryStore>;
  balances: Record<string, bigint | Error>;
  blessed?: Record<string, Address[]>;
  predicted?: Record<Hex, Address>;
  nowSeconds?: number;
  label?: string;
  entryOverrides?: Record<string, unknown>;
  code?: Address[];
  depositFee?: bigint;
  beneficiaryFee?: bigint;
  sipas?: Record<string, SipaFlags>;
  listed?: Address[];
  intent?: SipaIntent;
  junk?: Address[];
  outage?: Address[];
}) {
  const client = fakeClient({
    balances: args.balances,
    sipas: args.sipas,
    blessed: args.blessed ?? { [SIPA_FACTORY]: [SIPA_A, SIPA_B] },
    predicted: args.predicted,
    code: args.code,
    depositFee: args.depositFee,
    beneficiaryFee: args.beneficiaryFee,
    listed: args.listed,
    intent: args.intent,
    junk: args.junk,
    outage: args.outage,
  });
  const manifest = manifestOf([
    entry({ l2Broadcaster: broadcasterA.toString(), label: args.label ?? 'v1', ...args.entryOverrides }),
  ]);
  const result = await updateSipaSweeps({
    client: client as unknown as PublicClient,
    manifest,
    nodes: new Map([[args.label ?? 'v1', args.node]]),
    store: args.store,
    config: CONFIG,
    nowSeconds: args.nowSeconds ?? NOW,
    extractOperations: extract,
  });
  return { ...result, client };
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
    intent: SipaIntent.Deposit,
    deployArgs: {
      implementation: IMPLEMENTATION,
      intentHash,
      recoveryCommitment: RECOVERY,
      rollupVersion: 3n,
      resweepable: true,
      forwardingTable: FORWARDING_TABLE,
    },
  });
}

function subsidizedDeployAndSweepOf(
  depositSubsidy: Address,
  intent: SipaIntent,
  condition = L1OperationCondition.immediate(),
): BroadcastL1Operation {
  return buildSipaDeployAndSweepOperation({
    ...sweepParams(SIPA_E),
    condition,
    depositSubsidy,
    sipaFactory: SIPA_FACTORY,
    intent,
    deployArgs: {
      implementation: IMPLEMENTATION,
      intentHash: keccak256('0x'),
      recoveryCommitment: RECOVERY,
      rollupVersion: 3n,
      resweepable: true,
      forwardingTable: FORWARDING_TABLE,
    },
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

function row(sipa: Address, firstSeen: number): SipaSweepRow {
  return {
    label: 'v1',
    sipa,
    token: TOKEN,
    firstSeen,
    l2TxHash: TxHash.random().toString(),
    depositFee: '2',
    status: 'sweepable',
  };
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

type SipaFlags = { swept: boolean; resweepable: boolean };

function fakeClient(args: {
  balances?: Record<string, bigint | Error>;
  sipas?: Record<string, SipaFlags>;
  blessed?: Record<string, Address[]>;
  predicted?: Record<Hex, Address>;
  code?: Address[];
  depositFee?: bigint;
  beneficiaryFee?: bigint;
  listed?: Address[];
  intent?: SipaIntent;
  junk?: Address[];
  outage?: Address[];
}) {
  const feeReads: Address[] = [];
  const tipOf = (functionName: string, token: Address) =>
    args.junk?.includes(token)
      ? Promise.reject(new ContractFunctionZeroDataError({ functionName }))
      : args.outage?.includes(token)
        ? Promise.reject(new TimeoutError({ body: {}, url: 'http://rpc' }))
        : args.listed === undefined || args.listed.includes(token)
          ? Promise.resolve(args.depositFee ?? 2n)
          : Promise.reject(new ContractFunctionRevertedError({ abi: SIPAAbi, functionName }));
  const strandedReads: Address[] = [];
  const multicallSizes: number[] = [];
  const withCode = args.code ?? [TOKEN];
  const flagsOf = (address: Address) =>
    Object.entries(args.sipas ?? {}).find(([sipa]) => sipa.toLowerCase() === address.toLowerCase())?.[1];
  const client = {
    feeReads,
    strandedReads,
    multicallSizes,
    getCode: (call: { address: Address }) => Promise.resolve(withCode.includes(call.address) ? '0x6001' : '0x'),
    multicall: async (call: { contracts: ContractCall[]; multicallAddress: Address; batchSize: number }) => {
      expect(call.multicallAddress).toBe(MULTICALL3_ADDRESS);
      expect(call.batchSize).toBe(0);
      multicallSizes.push(call.contracts.length);
      const results = await Promise.allSettled(call.contracts.map(contract => client.readContract(contract)));
      return results.map(result =>
        result.status === 'fulfilled'
          ? { status: 'success', result: result.value }
          : { status: 'failure', error: result.reason as Error },
      );
    },
    readContract: (call: ContractCall): Promise<unknown> => {
      switch (call.functionName) {
        case 'swept':
        case 'resweepable': {
          const flags = flagsOf(call.address);
          if (call.functionName === 'swept') {
            strandedReads.push(getAddress(call.address));
          }
          return flags === undefined ? Promise.reject(new Error('no code')) : Promise.resolve(flags[call.functionName]);
        }
        case 'balanceOf': {
          const sipa = call.args![0] as Address;
          const balance = args.balances?.[`${sipa}:${call.address}`] ?? args.balances?.[sipa] ?? 0n;
          return balance instanceof Error ? Promise.reject(balance) : Promise.resolve(balance);
        }
        case 'forwardingTable':
          return Promise.resolve(FORWARDING_TABLE);
        case 'rowFor':
          feeReads.push(call.address);
          return tipOf(call.functionName, call.args![0] as Address).then(tip => [
            PORTAL_B,
            ZERO_ADDRESS,
            args.beneficiaryFee ?? 0n,
            tip,
          ]);
        case 'INTENT':
          return Promise.resolve(args.intent ?? SipaIntent.Deposit);
        case 'isBlessed':
          return Promise.resolve((args.blessed?.[call.address] ?? []).includes(call.args![0] as Address));
        case 'implementationFor':
          return Promise.resolve(
            [SipaIntent.Deposit, SipaIntent.UpdateMetadata].includes(call.args![0] as SipaIntent)
              ? IMPLEMENTATION
              : ZERO_ADDRESS,
          );
        default:
          expect(call.functionName).toBe('predictSIPA');
          return Promise.resolve(args.predicted?.[call.args![1] as Hex] ?? ZERO_ADDRESS);
      }
    },
  };
  return client;
}

type ContractCall = { address: Address; functionName: string; args?: readonly unknown[] };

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
