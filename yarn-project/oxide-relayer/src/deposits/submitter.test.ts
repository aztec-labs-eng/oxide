import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { type IL1TxStore, type L1TxRequest, type L1TxState, TxUtilsState } from '@aztec/ethereum/l1-tx-utils';
import { Buffer32 } from '@aztec/foundation/buffer';
import { ManualDateProvider } from '@aztec/foundation/timer';

import type { PriceOracle } from '@oxide/atlatl-oxide/types.js';

import type { QueuedL1TxUtils } from '@atlatl/atlatl-js';
import { createMPT } from '@ethereumjs/mpt';
import { RLP } from '@ethereumjs/rlp';
import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type Hex, keccak256 } from 'viem';

import type { DepositSubmissionConfig } from '../cli/config.js';
import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import type { KnownSIPA, StateStore } from '../state/types.js';
import { type RawRpcBlock, type RawRpcReceipt, encodeBlockHeader, encodeReceipt } from './funding_proof.js';
import { DepositSweepSubmitter, type DepositSweepSubmitterDeps } from './submitter.js';

const TOKEN = EthAddress.random();
const REGISTRY = EthAddress.random();
const PORTAL = EthAddress.random();
const POOL = EthAddress.random();
const FEE_STORE = EthAddress.random();
const SIPA = EthAddress.random();
const SENDER = EthAddress.random();
const SUBSIDY_MANAGER = EthAddress.random();
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

const KNOWN_SIPA: KnownSIPA = {
  registry: REGISTRY,
  sipaBroadcaster: AztecAddress.fromStringUnsafe(`0x${'22'.repeat(32)}`),
  l2LogId: '5:0xtx:0',
  recipientCommitment: Buffer32.fromString(`0x${'ab'.repeat(32)}`),
  recoveryAddress: EthAddress.random(),
  rollupVersion: 4n,
  depositPool: POOL,
  depositFeeStore: FEE_STORE,
  resweepable: true,
  sipa: SIPA,
};

const SWEEP_TARGET = { sipa: SIPA, token: TOKEN };
const SWAP_INPUT_TOKEN = EthAddress.random();
const SWAP_SWEEP_TARGET = { sipa: SIPA, token: SWAP_INPUT_TOKEN };
const NOW = new Date('2026-06-22T00:00:00.000Z');

function makeConfig(overrides: Partial<DepositSubmissionConfig> = {}): DepositSubmissionConfig {
  return {
    depositSubsidyManager: SUBSIDY_MANAGER,
    rewardReceiver: undefined,
    minProfit: 0n,
    retryBackoffMs: 30_000,
    ...overrides,
  };
}

interface FakeClientOpts {
  balance?: bigint;
  /** Balance returned from the second read on (failed-simulation re-read, mined-sweep reconcile), if different. */
  balanceAfter?: bigint;
  deployed?: boolean;
  swept?: boolean;
  rollupVersion?: number;
  depositFee?: bigint;
  depositSubsidy?: bigint;
  /** Account nonces for the NOT_MINED mempool check; defaults model a genuinely dropped tx (nonce free). */
  latestNonce?: number;
  pendingNonce?: number;
  /** Whether the SIPA already consumed the synthetic funding log. */
  fundingUsed?: boolean;
  /** No funding transfer discoverable on-chain at all. */
  noFunding?: boolean;
}

const FUNDER = EthAddress.random();
const FUNDING_TX = `0x${'aa'.repeat(32)}` as Hex;
const FUNDING_BLOCK = 90n;
const HEAD_BLOCK = 100n;
const TRANSFER_TOPIC = keccak256(Buffer.from('Transfer(address,address,uint256)'));

/**
 * A self-consistent one-receipt block funding the SIPA with `amount` of `token`: the header hashes to the block's
 * `hash` and the receipt trie roots to its `receiptsRoot`, so `buildFundingProof`'s self-checks pass against it.
 */
async function fundingFixture(token: string, amount: bigint) {
  const pad = (addr: string) => `0x${'00'.repeat(12)}${addr.slice(2)}` as Hex;
  const receipt: RawRpcReceipt & { blockHash?: Hex; blockNumber: Hex } = {
    type: '0x2',
    status: '0x1',
    cumulativeGasUsed: '0x5208',
    logsBloom: `0x${'00'.repeat(256)}`,
    logs: [
      {
        address: token as Hex,
        topics: [TRANSFER_TOPIC, pad(FUNDER.toString()), pad(SIPA.toString())],
        data: `0x${amount.toString(16).padStart(64, '0')}`,
        logIndex: '0x0',
      },
    ],
    transactionIndex: '0x0',
    transactionHash: FUNDING_TX,
    blockNumber: `0x${FUNDING_BLOCK.toString(16)}`,
  };
  const trie = await createMPT();
  await trie.put(RLP.encode(0n), encodeReceipt(receipt));
  const block: RawRpcBlock = {
    hash: '0x',
    parentHash: `0x${'00'.repeat(32)}`,
    sha3Uncles: `0x${'00'.repeat(32)}`,
    miner: `0x${'00'.repeat(20)}`,
    stateRoot: `0x${'00'.repeat(32)}`,
    transactionsRoot: `0x${'00'.repeat(32)}`,
    receiptsRoot: `0x${Buffer.from(trie.root()).toString('hex')}`,
    logsBloom: `0x${'00'.repeat(256)}`,
    difficulty: '0x0',
    number: `0x${FUNDING_BLOCK.toString(16)}`,
    gasLimit: '0x1c9c380',
    gasUsed: '0x5208',
    timestamp: '0x64',
    extraData: '0x',
    mixHash: `0x${'00'.repeat(32)}`,
    nonce: '0x0000000000000000',
  };
  block.hash = keccak256(encodeBlockHeader(block));
  receipt.blockHash = block.hash;
  return { block, receipts: [receipt] };
}

function fakeClient(opts: FakeClientOpts = {}) {
  let balanceReads = 0;
  const balances = [opts.balance ?? 1_000n, opts.balanceAfter ?? opts.balance ?? 1_000n];
  /** Tokens `balanceOf` was read against, so tests can pin the read to the target's token. */
  const balanceTokens: string[] = [];
  // The funding transfer carries the first-read balance, so the proven amount always fits what the submitter sees.
  let fixture: ReturnType<typeof fundingFixture> | undefined;
  const fixtureFor = (token: string) => (fixture ??= fundingFixture(token, balances[0]));
  return {
    balanceTokens,
    readContract: jest.fn((args: { functionName: string; address: string }) => {
      if (args.functionName === 'balanceOf') {
        balanceTokens.push(args.address.toLowerCase());
        const value = balances[Math.min(balanceReads, balances.length - 1)];
        balanceReads++;
        return Promise.resolve(value);
      }
      if (args.functionName === 'rollupVersion') {
        return Promise.resolve(opts.rollupVersion ?? 4);
      }
      if (args.functionName === 'depositFee') {
        return Promise.resolve(opts.depositFee ?? 0n);
      }
      if (args.functionName === 'depositSubsidy') {
        return Promise.resolve(opts.depositSubsidy ?? 0n);
      }
      if (args.functionName === 'swept') {
        return Promise.resolve(opts.swept ?? false);
      }
      if (args.functionName === 'usedFundings') {
        return Promise.resolve(opts.fundingUsed ?? false);
      }
      throw new Error(`unexpected readContract ${args.functionName}`);
    }),
    getCode: jest.fn(() => Promise.resolve(opts.deployed ? '0x6001' : '0x')),
    getBlockNumber: jest.fn(() => Promise.resolve(HEAD_BLOCK)),
    getLogs: jest.fn(async (args: { address: string }) => {
      if (opts.noFunding) {
        return [];
      }
      await fixtureFor(args.address);
      return [{ transactionHash: FUNDING_TX, logIndex: 0, blockNumber: FUNDING_BLOCK }];
    }),
    request: jest.fn(async (args: { method: string; params?: unknown[] }) => {
      const { block, receipts } = await fixtureFor(TOKEN.toString());
      switch (args.method) {
        case 'eth_getTransactionReceipt':
          return args.params?.[0] === FUNDING_TX ? receipts[0] : null;
        case 'eth_getBlockByHash':
          return args.params?.[0] === block.hash ? block : null;
        case 'eth_getBlockReceipts':
          return args.params?.[0] === block.hash ? receipts : null;
        default:
          throw new Error(`unexpected rpc method ${args.method}`);
      }
    }),
    estimateGas: jest.fn(() => Promise.resolve(100_000n)),
    estimateFeesPerGas: jest.fn(() => Promise.resolve({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n })),
    getTransactionCount: jest.fn((args: { blockTag: string }) =>
      Promise.resolve(args.blockTag === 'pending' ? (opts.pendingNonce ?? 0) : (opts.latestNonce ?? 0)),
    ),
  } as any;
}

interface GasPrice {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

interface FakeL1TxUtilsOpts {
  sendError?: Error;
  estimateGas?: bigint | Error;
  gasPrice?: GasPrice;
}

/** Drives both the QueuedL1TxUtils calls and the IL1TxStore that backs reconcile reads. */
function fakeL1TxUtilsAndStore(opts: FakeL1TxUtilsOpts = {}) {
  let nextId = 0;
  let nextNonce = 0;
  const states = new Map<number, L1TxState>();
  const account = SENDER.toString().toLowerCase();
  const gasPrice = opts.gasPrice ?? { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n };

  const sendTransactionWithGasPrice = jest.fn(
    (request: L1TxRequest, gasConfig?: { gasLimit?: bigint }, fee?: GasPrice) => {
      if (opts.sendError) {
        return Promise.reject(opts.sendError);
      }
      const id = nextId++;
      const nonce = nextNonce++;
      const txHash = `0x${(id + 1).toString(16).padStart(64, '0')}` as Hex;
      const state: L1TxState = {
        id,
        txHashes: [txHash],
        cancelTxHashes: [],
        gasLimit: gasConfig?.gasLimit ?? 100_000n,
        gasPrice: fee ?? gasPrice,
        txConfigOverrides: {},
        request: { to: request.to, data: request.data, value: request.value },
        status: TxUtilsState.SENT,
        nonce,
        sentAtL1Ts: new Date(),
        lastSentAtL1Ts: new Date(),
        blobInputs: undefined,
      };
      states.set(id, state);
      return Promise.resolve({ txHash, state });
    },
  );

  // doesn't resolve; tests externally advance the L1TxState status
  const monitor = jest.fn(() => new Promise<never>(() => undefined));

  const estimateGas = jest.fn((_account: string, _req: L1TxRequest) => {
    if (opts.estimateGas instanceof Error) {
      return Promise.reject(opts.estimateGas);
    }
    return Promise.resolve(typeof opts.estimateGas === 'bigint' ? opts.estimateGas : 100_000n);
  });

  const getGasPrice = jest.fn(() => Promise.resolve(gasPrice));

  const l1TxUtils = {
    sendTransaction: sendTransactionWithGasPrice,
    sendTransactionWithGasPrice,
    monitor,
    estimateGas,
    getGasPrice,
    getSenderAddress: () => SENDER,
  } as unknown as QueuedL1TxUtils;

  // The submitter only reads loadState; one test reads loadStates for a nonce assertion. The rest of
  // IL1TxStore is unused here, so stub a minimal object.
  const l1TxStore = {
    loadState: jest.fn((_a: string, id: number) => Promise.resolve(states.get(id))),
    loadStates: jest.fn(() => Promise.resolve([...states.values()])),
  } as unknown as IL1TxStore;

  const setStateOutcome = (id: number, status: TxUtilsState, receipt?: { status: 'success' | 'reverted' }) => {
    const s = states.get(id);
    if (!s) {
      throw new Error(`no state for id ${id}`);
    }
    s.status = status;
    if (receipt) {
      s.receipt = receipt as L1TxState['receipt'];
    }
  };

  return { l1TxUtils, l1TxStore, sendTransaction: sendTransactionWithGasPrice, account, setStateOutcome };
}

function fakeResolver(inScope = true) {
  return { inScopePools: jest.fn(() => Promise.resolve({ match: () => ({ inScope }) })) } as any;
}

function fakePriceOracle(opts: { nativePrice?: bigint; tokenPrice?: bigint } = {}): PriceOracle {
  const nativePrice = opts.nativePrice ?? 1n;
  const tokenPrice = opts.tokenPrice ?? 1n;
  return {
    getGasCost: (gas: bigint) => Promise.resolve(gas),
    getBaseFee: () => Promise.resolve(0n),
    getNativeTokenPrice: (value: bigint) => Promise.resolve(value * nativePrice),
    getTokenPrice: (_token: EthAddress, value: bigint) => Promise.resolve(value * tokenPrice),
    getTokenAmountForNative: (_token: EthAddress, nativeValue: bigint, _roundUp: boolean) =>
      Promise.resolve(nativeValue),
  };
}

function makeSubmitter(
  store: StateStore,
  opts: {
    client?: ReturnType<typeof fakeClient>;
    l1?: ReturnType<typeof fakeL1TxUtilsAndStore>;
    resolver?: ReturnType<typeof fakeResolver>;
    config?: DepositSubmissionConfig;
    allowUnprofitable?: boolean;
    maxFeePerGas?: bigint;
    dateProvider?: ManualDateProvider;
    priceOracle?: PriceOracle;
    isCompliant?: DepositSweepSubmitterDeps['isCompliant'];
  } = {},
): DepositSweepSubmitter {
  const l1 = opts.l1 ?? fakeL1TxUtilsAndStore();
  return new DepositSweepSubmitter({
    publicClient: opts.client ?? fakeClient(),
    l1TxUtils: l1.l1TxUtils,
    l1TxStore: l1.l1TxStore,
    store,
    resolverReader: opts.resolver ?? fakeResolver(),
    registry: REGISTRY,
    portal: PORTAL,
    portalToken: TOKEN,
    priceOracle: opts.priceOracle ?? fakePriceOracle(),
    chainId: 1n,
    allowUnprofitable: opts.allowUnprofitable ?? true,
    maxFeePerGas: opts.maxFeePerGas,
    config: opts.config ?? makeConfig(),
    dateProvider: opts.dateProvider ?? new ManualDateProvider(NOW.getTime()),
    isCompliant: opts.isCompliant,
  });
}

async function seedTarget(store: StateStore): Promise<void> {
  await store.upsertKnownSIPA(KNOWN_SIPA);
  await store.upsertPendingSIPASweep(SWEEP_TARGET);
}

describe('DepositSweepSubmitter', () => {
  it('deploys and sweeps an undeployed SIPA via Multicall3, then confirms', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const dateProvider = new ManualDateProvider(NOW.getTime());
      const client = fakeClient({ deployed: false, balanceAfter: 0n });
      const l1 = fakeL1TxUtilsAndStore();
      const submitter = makeSubmitter(store, { client, l1, dateProvider });

      const summary = await submitter.runOnce();
      expect(summary.submitted).toBe(1);
      // Undeployed -> batched through Multicall3.
      expect(l1.sendTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ to: MULTICALL3.toLowerCase() }),
        expect.objectContaining({ gasLimit: 100_000n }),
        { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n },
      );
      const link = await store.getDepositTxLink(SWEEP_TARGET);
      expect(link).toBeDefined();
      // Target stays until confirmed.
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();

      // Advance past the backoff and signal the tx mined.
      dateProvider.advanceTimeMs(31_000);
      l1.setStateOutcome(0, TxUtilsState.MINED, { status: 'success' });

      const second = await submitter.runOnce();
      expect(second.confirmed).toBe(1);
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
      await expect(store.getDepositTxLink(SWEEP_TARGET)).resolves.toBeUndefined();
    });
  });

  it('sweeps a deployed SIPA directly without Multicall3', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ deployed: true });
      const l1 = fakeL1TxUtilsAndStore();

      await makeSubmitter(store, { client, l1 }).runOnce();

      expect(l1.sendTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ to: SIPA.toString() }),
        expect.anything(),
        { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n },
      );
    });
  });

  it('sends with the same gas price used for profitability', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const gasPrice = { maxFeePerGas: 42n, maxPriorityFeePerGas: 7n };
      const l1 = fakeL1TxUtilsAndStore({ gasPrice });

      await makeSubmitter(store, { l1 }).runOnce();

      expect(l1.sendTransaction).toHaveBeenCalledWith(expect.anything(), expect.anything(), gasPrice);
    });
  });

  it('deletes a target whose balance is zero without submitting', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ balance: 0n });
      const l1 = fakeL1TxUtilsAndStore();

      const summary = await makeSubmitter(store, { client, l1 }).runOnce();

      expect(summary.deleted).toBe(1);
      expect(l1.sendTransaction).not.toHaveBeenCalled();
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
    });
  });

  it('retires a non-resweepable SIPA already swept by someone else', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, resweepable: false });
      await store.upsertPendingSIPASweep(SWEEP_TARGET);
      // Deployed, swept on-chain, and topped up again: the balance is unsweepable.
      const client = fakeClient({ deployed: true, swept: true, balance: 1_000n });
      const l1 = fakeL1TxUtilsAndStore();

      const summary = await makeSubmitter(store, { client, l1 }).runOnce();

      expect(summary.deleted).toBe(1);
      expect(l1.sendTransaction).not.toHaveBeenCalled();
      await expect(store.getKnownSIPA(SIPA)).resolves.toMatchObject({ retiredAt: expect.any(Date) });
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
    });
  });

  it('sweeps an unswept non-resweepable SIPA, then retires it once confirmed', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, resweepable: false });
      await store.upsertPendingSIPASweep(SWEEP_TARGET);
      const dateProvider = new ManualDateProvider(NOW.getTime());
      // Top-up lands after the sweep: the leftover balance must not requeue a non-resweepable SIPA.
      const client = fakeClient({ deployed: true, swept: false, balanceAfter: 500n });
      const l1 = fakeL1TxUtilsAndStore();
      const submitter = makeSubmitter(store, { client, l1, dateProvider });

      const summary = await submitter.runOnce();
      expect(summary.submitted).toBe(1);

      dateProvider.advanceTimeMs(31_000);
      l1.setStateOutcome(0, TxUtilsState.MINED, { status: 'success' });

      const second = await submitter.runOnce();
      expect(second.confirmed).toBe(1);
      expect(second.deleted).toBe(1);
      await expect(store.getKnownSIPA(SIPA)).resolves.toMatchObject({ retiredAt: expect.any(Date) });
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
    });
  });

  it('defers a target whose pool is no longer in scope', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtilsAndStore();

      await makeSubmitter(store, { l1, resolver: fakeResolver(false) }).runOnce();

      expect(l1.sendTransaction).not.toHaveBeenCalled();
      const target = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(target?.nextCheckAt).toBeDefined();
      expect(target?.lastReason).toBeUndefined();
    });
  });

  it('treats a simulation revert with a drained balance as terminal', async () => {
    await withStore(async store => {
      await seedTarget(store);
      // First balance read nonzero, simulation reverts, second read shows it was swept.
      const client = fakeClient({ balance: 1_000n, balanceAfter: 0n });
      const l1 = fakeL1TxUtilsAndStore({ estimateGas: new Error('execution reverted') });

      const summary = await makeSubmitter(store, { client, l1 }).runOnce();

      expect(summary.deleted).toBe(1);
      expect(l1.sendTransaction).not.toHaveBeenCalled();
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
    });
  });

  it('defers, rather than deletes, when simulation fails but the balance is still present', async () => {
    await withStore(async store => {
      await seedTarget(store);
      // Balance stays nonzero across both reads, so the simulation failure is transient, not a drain.
      const client = fakeClient({ balance: 1_000n });
      const l1 = fakeL1TxUtilsAndStore({ estimateGas: new Error('execution reverted') });

      const summary = await makeSubmitter(store, { client, l1 }).runOnce();

      expect(summary.deferred).toBe(1);
      expect(summary.deleted).toBe(0);
      expect(l1.sendTransaction).not.toHaveBeenCalled();
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();
    });
  });

  it('defers a target whose pool no longer pins the expected rollup version', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ rollupVersion: 5 });
      const l1 = fakeL1TxUtilsAndStore();

      await makeSubmitter(store, { client, l1 }).runOnce();

      expect(l1.sendTransaction).not.toHaveBeenCalled();
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();
    });
  });

  it('defers without writing a link when the broadcast fails', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtilsAndStore({ sendError: new Error('rpc unavailable') });

      const summary = await makeSubmitter(store, { l1 }).runOnce();

      expect(summary.submitted).toBe(0);
      expect(summary.deferred).toBe(1);
      await expect(store.getDepositTxLink(SWEEP_TARGET)).resolves.toBeUndefined();
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();
    });
  });

  it('defers an unprofitable sweep with a reason', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtilsAndStore();

      await makeSubmitter(store, { l1, allowUnprofitable: false }).runOnce();

      expect(l1.sendTransaction).not.toHaveBeenCalled();
      const target = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(target?.lastReason).toBe('unprofitable');
      expect(target?.nextCheckAt).toBeDefined();
    });
  });

  it('submits allow-unprofitable sweeps without reward pricing', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient();
      const l1 = fakeL1TxUtilsAndStore();
      const priceOracle = {
        getGasCost: jest.fn((_gas: bigint) => Promise.reject(new Error('unused'))),
        getBaseFee: jest.fn(() => Promise.reject(new Error('unused'))),
        getNativeTokenPrice: jest.fn((_value: bigint) => Promise.reject(new Error('unused'))),
        getTokenPrice: jest.fn((_token: EthAddress, _value: bigint) => Promise.reject(new Error('unused'))),
        getTokenAmountForNative: jest.fn((_token: EthAddress, _value: bigint, _roundUp: boolean) =>
          Promise.reject(new Error('unused')),
        ),
      };

      const summary = await makeSubmitter(store, { client, l1, priceOracle }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
      expect(priceOracle.getNativeTokenPrice).not.toHaveBeenCalled();
      expect(priceOracle.getTokenPrice).not.toHaveBeenCalled();
      expect(client.readContract).not.toHaveBeenCalledWith(expect.objectContaining({ functionName: 'depositFee' }));
    });
  });

  it('still enforces the max fee cap when allow-unprofitable is set', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtilsAndStore({ gasPrice: { maxFeePerGas: 100n, maxPriorityFeePerGas: 1n } });

      const summary = await makeSubmitter(store, { l1, allowUnprofitable: true, maxFeePerGas: 50n }).runOnce();

      expect(summary.deferred).toBe(1);
      expect(l1.sendTransaction).not.toHaveBeenCalled();
      const target = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(target?.lastReason).toBe('gas_too_high');
    });
  });

  it('submits when the sender-funded deposit fee covers oracle-priced gas', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ depositFee: 2_000_000n });
      const l1 = fakeL1TxUtilsAndStore();
      const config = makeConfig({ minProfit: 500_000n });

      const summary = await makeSubmitter(store, { client, l1, config, allowUnprofitable: false }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
    });
  });

  it('prices the token reward before comparing it with gas cost', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ depositFee: 500_000n });
      const l1 = fakeL1TxUtilsAndStore();
      const config = makeConfig({ minProfit: 500_000n });
      const priceOracle = fakePriceOracle({ tokenPrice: 3n });

      const summary = await makeSubmitter(store, {
        client,
        l1,
        config,
        priceOracle,
        allowUnprofitable: false,
      }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
    });
  });

  it('defers when oracle pricing makes the token reward unprofitable', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ depositFee: 2_000_000n });
      const l1 = fakeL1TxUtilsAndStore();
      const priceOracle = fakePriceOracle({ nativePrice: 3n, tokenPrice: 1n });

      await makeSubmitter(store, { client, l1, priceOracle, allowUnprofitable: false }).runOnce();

      expect(l1.sendTransaction).not.toHaveBeenCalled();
      const target = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(target?.lastReason).toBe('unprofitable');
    });
  });

  it('pins a maxFeePerGas above the network estimate when the reward affords more', async () => {
    await withStore(async store => {
      await seedTarget(store);
      // (2_000_000 fee - 500_000 minProfit) / 100_000 gas = 15, above the network's 10.
      const client = fakeClient({ depositFee: 2_000_000n });
      const l1 = fakeL1TxUtilsAndStore();
      const config = makeConfig({ minProfit: 500_000n });

      await makeSubmitter(store, { client, l1, config, allowUnprofitable: false }).runOnce();

      expect(l1.sendTransaction).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
        maxFeePerGas: 15n,
        maxPriorityFeePerGas: 1n,
      });
    });
  });

  it('caps the raised maxFeePerGas at the operator ceiling', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ depositFee: 2_000_000n });
      const l1 = fakeL1TxUtilsAndStore();
      const config = makeConfig({ minProfit: 500_000n });

      const summary = await makeSubmitter(store, {
        client,
        l1,
        config,
        allowUnprofitable: false,
        maxFeePerGas: 12n,
      }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(l1.sendTransaction).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
        maxFeePerGas: 12n,
        maxPriorityFeePerGas: 1n,
      });
    });
  });

  it('submits when fee plus subsidy clears the profit floor', async () => {
    await withStore(async store => {
      await seedTarget(store);
      // gas cost = 100_000 gas * 10 wei; fee + subsidy exceeds it without the unprofitable override.
      const client = fakeClient({ depositFee: 800_000n, depositSubsidy: 400_000n });
      const l1 = fakeL1TxUtilsAndStore();
      const config = makeConfig({ minProfit: 100_000n });

      const summary = await makeSubmitter(store, { client, l1, config, allowUnprofitable: false }).runOnce();

      expect(summary.submitted).toBe(1);
    });
  });

  it('does not resubmit while the previous tx is still in flight', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const dateProvider = new ManualDateProvider(NOW.getTime());
      const l1 = fakeL1TxUtilsAndStore();
      const submitter = makeSubmitter(store, { l1, dateProvider });

      await submitter.runOnce();
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);

      // Next due cycle: state still SENT -> no new broadcast.
      dateProvider.advanceTimeMs(31_000);
      await submitter.runOnce();
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
    });
  });

  it('does not resubmit while a same-nonce cancellation of the previous tx is in flight', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const dateProvider = new ManualDateProvider(NOW.getTime());
      const l1 = fakeL1TxUtilsAndStore();
      const submitter = makeSubmitter(store, { l1, dateProvider });

      await submitter.runOnce();
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);

      // The tx timed out and L1TxUtils is now monitoring a same-nonce cancellation: still non-terminal.
      l1.setStateOutcome(0, TxUtilsState.CANCELLED);
      dateProvider.advanceTimeMs(31_000);
      await submitter.runOnce();

      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
      await expect(store.getDepositTxLink(SWEEP_TARGET)).resolves.toBeDefined();
    });
  });

  it('pipelines multiple due targets with sequential nonces', async () => {
    await withStore(async store => {
      const other = EthAddress.random();
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, l2LogId: '6:0xtx:0', sipa: other });
      await store.upsertPendingSIPASweep(SWEEP_TARGET);
      await store.upsertPendingSIPASweep({ sipa: other, token: TOKEN });
      const l1 = fakeL1TxUtilsAndStore();

      const summary = await makeSubmitter(store, { l1 }).runOnce();

      expect(summary.submitted).toBe(2);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(2);
      const states = await l1.l1TxStore.loadStates(l1.account);
      expect(states.map(s => s.nonce)).toEqual([0, 1]);
    });
  });

  it('re-sweeps when a top-up lands before the mined sweep reconciles', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const dateProvider = new ManualDateProvider(NOW.getTime());
      const client = fakeClient({ deployed: true });
      const l1 = fakeL1TxUtilsAndStore();
      const submitter = makeSubmitter(store, { client, l1, dateProvider });

      await submitter.runOnce();
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
      l1.setStateOutcome(0, TxUtilsState.MINED, { status: 'success' });
      dateProvider.advanceTimeMs(31_000);

      // Balance still nonzero at reconcile: the sweep mined but a top-up already landed. The target must survive.
      const second = await submitter.runOnce();
      expect(second.confirmed).toBe(1);
      await expect(store.getDepositTxLink(SWEEP_TARGET)).resolves.toBeUndefined();
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();

      // Next poll sweeps the topped-up balance.
      dateProvider.advanceTimeMs(31_000);
      const third = await submitter.runOnce();
      expect(third.submitted).toBe(1);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(2);
    });
  });

  it('clears the link and defers when the prior tx reverted', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const dateProvider = new ManualDateProvider(NOW.getTime());
      const l1 = fakeL1TxUtilsAndStore();
      const submitter = makeSubmitter(store, { l1, dateProvider });

      await submitter.runOnce();
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);

      l1.setStateOutcome(0, TxUtilsState.MINED, { status: 'reverted' });
      dateProvider.advanceTimeMs(31_000);
      await submitter.runOnce();

      // Link cleared so the target is eligible to retry, but no fresh send on this poll.
      await expect(store.getDepositTxLink(SWEEP_TARGET)).resolves.toBeUndefined();
      const target = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(target?.nextCheckAt).toBeDefined();
    });
  });

  it('clears the link and defers when the prior tx was dropped', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const dateProvider = new ManualDateProvider(NOW.getTime());
      const l1 = fakeL1TxUtilsAndStore();
      const submitter = makeSubmitter(store, { l1, dateProvider });

      await submitter.runOnce();
      l1.setStateOutcome(0, TxUtilsState.NOT_MINED);
      dateProvider.advanceTimeMs(31_000);
      await submitter.runOnce();

      await expect(store.getDepositTxLink(SWEEP_TARGET)).resolves.toBeUndefined();
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();
    });
  });

  it('holds the link while a NOT_MINED tx still occupies its nonce in the mempool', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const dateProvider = new ManualDateProvider(NOW.getTime());
      // Nonce 0 is unconsumed on-chain but a tx for it is still pending.
      const client = fakeClient({ latestNonce: 0, pendingNonce: 1 });
      const l1 = fakeL1TxUtilsAndStore();
      const submitter = makeSubmitter(store, { client, l1, dateProvider });

      await submitter.runOnce();
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);

      // A cancellation that failed to send records NOT_MINED while the original is still live; resubmitting
      // now would stack a duplicate sweep at the next nonce.
      l1.setStateOutcome(0, TxUtilsState.NOT_MINED);
      dateProvider.advanceTimeMs(31_000);
      await submitter.runOnce();

      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
      await expect(store.getDepositTxLink(SWEEP_TARGET)).resolves.toBeDefined();
    });
  });

  it('discards a non-compliant sweep and never broadcasts', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtilsAndStore();

      const summary = await makeSubmitter(store, { l1, isCompliant: () => false }).runOnce();

      expect(summary.deleted).toBe(1);
      expect(summary.submitted).toBe(0);
      expect(l1.sendTransaction).not.toHaveBeenCalled();
      // A definitive non-compliant verdict is terminal: the target is removed and the SIPA is blocked so
      // discovery never recreates it.
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
      const blocked = await store.listBlockedSIPAs();
      expect(blocked.map(a => a.toString())).toContain(SIPA.toString());
    });
  });

  it('defers (keeps for retry) when the compliance check errors', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtilsAndStore();
      const isCompliant = () => {
        throw new Error('screening API unavailable');
      };

      const summary = await makeSubmitter(store, { l1, isCompliant }).runOnce();

      expect(summary.deferred).toBe(1);
      expect(summary.deleted).toBe(0);
      expect(l1.sendTransaction).not.toHaveBeenCalled();
      const target = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(target?.lastReason).toBe('screening_error');
      expect(target?.nextCheckAt).toBeDefined();
    });
  });

  it('submits a compliant sweep', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtilsAndStore();

      const summary = await makeSubmitter(store, { l1, isCompliant: () => true }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
    });
  });

  it('screens the sipa and recovery address of the target', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const isCompliant = jest.fn((_input: { sipa: EthAddress; recoveryAddress: EthAddress }) => true);

      await makeSubmitter(store, { l1: fakeL1TxUtilsAndStore(), isCompliant }).runOnce();

      expect(isCompliant).toHaveBeenCalledTimes(1);
      const input = isCompliant.mock.calls[0][0];
      expect(input.sipa.equals(SIPA)).toBe(true);
      expect(input.recoveryAddress.equals(KNOWN_SIPA.recoveryAddress)).toBe(true);
    });
  });

  // Reading the portal underlying instead sees zero and drops every swap-input target as empty.
  it('reads the balance of the target token, not the portal underlying', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertPendingSIPASweep(SWAP_SWEEP_TARGET);
      const client = fakeClient();

      const summary = await makeSubmitter(store, { client, l1: fakeL1TxUtilsAndStore() }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(client.balanceTokens).toContain(SWAP_INPUT_TOKEN.toString().toLowerCase());
      expect(client.balanceTokens).not.toContain(TOKEN.toString().toLowerCase());
      await expect(store.getDepositTxLink(SWAP_SWEEP_TARGET)).resolves.toBeDefined();
    });
  });

  it('sweeps with the target token', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertPendingSIPASweep(SWAP_SWEEP_TARGET);
      const l1 = fakeL1TxUtilsAndStore();

      await makeSubmitter(store, { client: fakeClient({ deployed: true }), l1 }).runOnce();

      const data = l1.sendTransaction.mock.calls[0][0].data as Hex;
      expect(data.toLowerCase()).toContain(SWAP_INPUT_TOKEN.toString().slice(2).toLowerCase());
    });
  });

  it('defers when no funding transfer is provable', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtilsAndStore();

      const summary = await makeSubmitter(store, { client: fakeClient({ noFunding: true }), l1 }).runOnce();

      expect(summary.deferred).toBe(1);
      expect(summary.submitted).toBe(0);
      expect(l1.sendTransaction).not.toHaveBeenCalled();
      const pending = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(pending?.nextCheckAt).toBeDefined();
    });
  });

  it('defers when the only provable funding was already swept', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtilsAndStore();

      const summary = await makeSubmitter(store, {
        client: fakeClient({ deployed: true, fundingUsed: true }),
        l1,
      }).runOnce();

      expect(summary.deferred).toBe(1);
      expect(summary.submitted).toBe(0);
      expect(l1.sendTransaction).not.toHaveBeenCalled();
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-submitter-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
