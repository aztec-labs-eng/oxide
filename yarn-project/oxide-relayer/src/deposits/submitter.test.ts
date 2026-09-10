import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { type L1TxRequest, type L1TxState, TxUtilsState } from '@aztec/ethereum/l1-tx-utils';
import { Buffer32 } from '@aztec/foundation/buffer';
import { TimeoutError } from '@aztec/foundation/error';
import type { Logger } from '@aztec/foundation/log';
import { ManualDateProvider } from '@aztec/foundation/timer';

import { encodeDepositIntentData, encodeIntentPayload } from '@oxide/l1-contracts';
import { type SipaScreener, UnscreenableSipaError } from '@oxide/watcher-lib/sanctions';

import type { ChainlinkPriceOracle, RelayerL1TxUtils } from '@atlatl/atlatl-js';
import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  type Hex,
  type TransactionReceipt,
  encodeAbiParameters,
  encodeFunctionResult,
  maxUint256,
  multicall3Abi,
} from 'viem';

import type { DepositSubmissionConfig } from '../cli/config.js';
import { LogRecorder } from '../log_recorder.js';
import type { RelayerTelemetry } from '../relayer_telemetry.js';
import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import type { KnownSIPA, StateStore } from '../state/types.js';
import type { ResolverRegistryReader } from './resolver_registry.js';
import { DepositSweepSubmitter } from './submitter.js';

const TOKEN = EthAddress.random();
const REGISTRY = EthAddress.random();
const SIPA_FACTORY = EthAddress.random();
const POOL = EthAddress.random();
const SIPA = EthAddress.random();
const SENDER = EthAddress.random();
const SUBSIDY_MANAGER = EthAddress.random();
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

// A deposit intent: intentData is the abi-encoded recipient commitment, proofs are empty.
const INTENT_DATA = encodeDepositIntentData(`0x${'ab'.repeat(32)}`);
const INTENT_PAYLOAD = Buffer.from(encodeIntentPayload(INTENT_DATA, '0x').slice(2), 'hex');

const KNOWN_SIPA: KnownSIPA = {
  registry: REGISTRY,
  sipaBroadcaster: AztecAddress.fromStringUnsafe(`0x${'22'.repeat(32)}`),
  l2LogId: '5:0xtx:0',
  implementation: EthAddress.random(),
  intentHash: Buffer32.fromString(`0x${'ab'.repeat(32)}`),
  intentPayload: INTENT_PAYLOAD,
  recoveryAddress: EthAddress.random(),
  rollupVersion: 4n,
  depositPool: POOL,
  resweepable: true,
  sipa: SIPA,
};

const SWEEP_TARGET = { sipa: SIPA, token: TOKEN };
const SWAP_INPUT_TOKEN = EthAddress.random();
const SWAP_SWEEP_TARGET = { sipa: SIPA, token: SWAP_INPUT_TOKEN };
const NOW = new Date('2026-06-22T00:00:00.000Z');
const CLEAN_SCREENER: SipaScreener = { isSanctioned: () => Promise.resolve(false) };
const LISTED_SCREENER: SipaScreener = { isSanctioned: () => Promise.resolve(true) };

function makeConfig(overrides: Partial<DepositSubmissionConfig> = {}): DepositSubmissionConfig {
  return {
    rewardReceiver: undefined,
    minProfit: 0n,
    retryBackoffMs: 30_000,
    batchSize: 10,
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
  blockNumber?: bigint;
  /** Gas the priced sweep estimate returns, or the error it rejects with. */
  estimateGas?: bigint | Error;
}

function fakeClient(opts: FakeClientOpts = {}) {
  let balanceReads = 0;
  let blockNumber = opts.blockNumber ?? 100n;
  const balances = [opts.balance ?? 1_000n, opts.balanceAfter ?? opts.balance ?? 1_000n];
  /** Tokens `balanceOf` was read against, so tests can pin the read to the target's token. */
  const balanceTokens: string[] = [];
  return {
    balanceTokens,
    setBlockNumber(value: bigint) {
      blockNumber = value;
    },
    getBlockNumber: jest.fn(() => Promise.resolve(blockNumber)),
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
      if (args.functionName === 'swept') {
        return Promise.resolve(opts.swept ?? false);
      }
      throw new Error(`unexpected readContract ${args.functionName}`);
    }),
    getCode: jest.fn(() => Promise.resolve(opts.deployed ? '0x6001' : '0x')),
    // The subsidy is only knowable by running the sweep, so the submitter simulates it. An undeployed SIPA is
    // swept through Multicall3, which is what these targets are, so the sweep's word rides in `aggregate3`'s result.
    call: jest.fn(() =>
      Promise.resolve({
        data: encodeFunctionResult({
          abi: multicall3Abi,
          functionName: 'aggregate3',
          result: [
            { success: true, returnData: '0x' as Hex },
            { success: true, returnData: encodeAbiParameters([{ type: 'uint256' }], [opts.depositSubsidy ?? 0n]) },
          ],
        }),
      }),
    ),
    estimateGas: jest.fn(() =>
      opts.estimateGas instanceof Error
        ? Promise.reject(opts.estimateGas)
        : Promise.resolve(opts.estimateGas ?? 100_000n),
    ),
    estimateFeesPerGas: jest.fn(() => Promise.resolve({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n })),
  } as any;
}

interface GasPrice {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

interface FakeL1TxUtilsOpts {
  sendError?: Error;
  gasPrice?: GasPrice;
  /** Terminal outcome each send's `settled` monitor reports; a mined success when omitted. */
  outcome?: 'success' | 'reverted' | 'timeout';
  /** Per-send terminal outcomes. */
  outcomes?: Array<'success' | 'reverted' | 'timeout'>;
  /** Per-send monitor results. These let a test keep a batch active. */
  settled?: Promise<TransactionReceipt>[];
  /** Per-send gates that delay RPC acceptance. */
  sendDelays?: Promise<void>[];
}

function fakeL1TxUtils(opts: FakeL1TxUtilsOpts = {}) {
  let nextId = 0;
  let nextNonce = 0;
  const states: L1TxState[] = [];
  const gasPrice = opts.gasPrice ?? { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n };

  const sendTransactionWithGasPrice = jest.fn(
    async (request: L1TxRequest, gasConfig?: { gasLimit?: bigint }, fee?: GasPrice) => {
      if (opts.sendError) {
        throw opts.sendError;
      }
      const id = nextId++;
      await opts.sendDelays?.[id];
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
      states.push(state);
      const outcome = opts.outcomes?.[id] ?? opts.outcome ?? 'success';
      const settled =
        opts.settled?.[id] ??
        (outcome === 'timeout'
          ? Promise.reject(new TimeoutError(`L1 transaction with nonce ${nonce} expired without a receipt`))
          : Promise.resolve({ status: outcome } as unknown as TransactionReceipt));
      // Pre-handled branch, like the real RelayerL1TxUtils provides.
      settled.catch(() => undefined);
      return { txHash, state, settled };
    },
  );

  const getGasPrice = jest.fn(() => Promise.resolve(gasPrice));
  const l1TxUtils = {
    sendTransaction: sendTransactionWithGasPrice,
    sendTransactionWithGasPrice,
    getGasPrice,
    getSenderAddress: () => SENDER,
  } as unknown as RelayerL1TxUtils;

  return {
    l1TxUtils,
    sendTransaction: sendTransactionWithGasPrice,
    states,
  };
}

function createDeferred<T>() {
  let resolve: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve: resolve! };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) {
      return;
    }
    await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Condition was not met');
}

async function waitForAsync(condition: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await condition()) {
      return;
    }
    await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Condition was not met');
}

function fakeResolver(inScope = true) {
  return { inScopePools: jest.fn(() => Promise.resolve({ match: () => ({ inScope }) })) } as any;
}

function fakePriceOracle(opts: { usdPerWei?: bigint } = {}): ChainlinkPriceOracle {
  const usdPerWei = opts.usdPerWei ?? 1n;
  return {
    weiToUSD: (wei: bigint) => Promise.resolve(wei * usdPerWei),
  } as unknown as ChainlinkPriceOracle;
}

function makeSubmitter(
  store: StateStore,
  opts: {
    client?: ReturnType<typeof fakeClient>;
    l1?: ReturnType<typeof fakeL1TxUtils>;
    resolver?: ReturnType<typeof fakeResolver>;
    config?: DepositSubmissionConfig;
    allowUnprofitable?: boolean;
    dateProvider?: ManualDateProvider;
    priceOracle?: ChainlinkPriceOracle;
    sipaScreener?: SipaScreener;
    maxSweepsPerPoll?: number;
    telemetry?: RelayerTelemetry;
    logger?: Logger;
  } = {},
): DepositSweepSubmitter {
  const l1 = opts.l1 ?? fakeL1TxUtils();
  return new DepositSweepSubmitter({
    publicClient: opts.client ?? fakeClient(),
    l1TxUtils: l1.l1TxUtils,
    store,
    resolverReader: opts.resolver ?? fakeResolver(),
    sipaFactory: SIPA_FACTORY,
    portalToken: TOKEN,
    depositSubsidyManager: SUBSIDY_MANAGER,
    priceOracle: opts.priceOracle ?? fakePriceOracle(),
    chainId: 1n,
    allowUnprofitable: opts.allowUnprofitable ?? true,
    config: opts.config ?? makeConfig(),
    dateProvider: opts.dateProvider ?? new ManualDateProvider(NOW.getTime()),
    sipaScreener: opts.sipaScreener ?? CLEAN_SCREENER,
    maxSweepsPerPoll: opts.maxSweepsPerPoll,
    telemetry: opts.telemetry,
    logger: opts.logger,
  });
}

async function seedTarget(store: StateStore): Promise<void> {
  await store.upsertKnownSIPA(KNOWN_SIPA);
  await store.upsertPendingSIPASweep(SWEEP_TARGET);
}

describe('DepositSweepSubmitter deferral logging', () => {
  /** A resolver that serves no pool, so every sweep defers with `pool_out_of_scope`. */
  const outOfScopeResolver = () =>
    ({
      inScopePools: () => Promise.resolve({ match: () => ({ inScope: false }) }),
    }) as unknown as ResolverRegistryReader;

  it('logs a held cause once, then at debug', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const recorder = new LogRecorder();
      const submitter = makeSubmitter(store, {
        resolver: outOfScopeResolver(),
        config: makeConfig({ retryBackoffMs: 0 }),
        logger: recorder.logger('deposit-submitter'),
      });

      await submitter.runOnce();
      await submitter.runOnce();
      await submitter.runOnce();

      const lines = recorder.lines.filter(line => line.event === 'deposit_sweep_deferred');
      expect(lines.map(line => line.level)).toEqual(['info', 'debug', 'debug']);
    });
  });

  it('reports the same cause again for a target that is deleted and recreated', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const recorder = new LogRecorder();
      const submitter = makeSubmitter(store, {
        resolver: outOfScopeResolver(),
        config: makeConfig({ retryBackoffMs: 0 }),
        logger: recorder.logger('deposit-submitter'),
      });

      await submitter.runOnce();
      await store.deletePendingSIPASweepsForTarget(SWEEP_TARGET);
      await store.upsertPendingSIPASweep(SWEEP_TARGET);
      await submitter.runOnce();

      const lines = recorder.lines.filter(line => line.event === 'deposit_sweep_deferred');
      expect(lines.map(line => line.level)).toEqual(['info', 'info']);
    });
  });

  it('counts nothing when the target is gone before the deferral is written', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const recorder = new LogRecorder();
      const submitter = makeSubmitter(store, {
        resolver: outOfScopeResolver(),
        config: makeConfig({ retryBackoffMs: 0 }),
        logger: recorder.logger('deposit-submitter'),
      });
      const updateRetry = store.updatePendingSIPASweepRetry.bind(store);
      store.updatePendingSIPASweepRetry = async (target, retry) => {
        await store.deletePendingSIPASweepsForTarget(target);
        return await updateRetry(target, retry);
      };

      const summary = await submitter.runOnce();

      expect(summary).toMatchObject({ deferred: 0, deferredChanged: 0 });
      const lines = recorder.lines.filter(line => line.event === 'deposit_sweep_deferred');
      expect(lines.map(line => line.level)).toEqual(['debug']);
    });
  });

  it('records the defer cause on the counter', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const sweepOutcome = jest.fn();
      const submitter = makeSubmitter(store, {
        resolver: outOfScopeResolver(),
        config: makeConfig({ retryBackoffMs: 0 }),
        telemetry: { sweepOutcome } as unknown as RelayerTelemetry,
      });

      await submitter.runOnce();

      expect(sweepOutcome).toHaveBeenCalledWith('deferred', 'pool_out_of_scope');
    });
  });

  it('counts a held cause out of the summary that opens the cycle line', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const submitter = makeSubmitter(store, {
        resolver: outOfScopeResolver(),
        config: makeConfig({ retryBackoffMs: 0 }),
      });

      const first = await submitter.runOnce();
      const second = await submitter.runOnce();

      expect(first).toMatchObject({ deferred: 1, deferredChanged: 1 });
      expect(second).toMatchObject({ deferred: 1, deferredChanged: 0 });
    });
  });
});

describe('DepositSweepSubmitter', () => {
  it('deploys and sweeps an undeployed SIPA via Multicall3, then confirms', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ deployed: false, balanceAfter: 0n });
      const l1 = fakeL1TxUtils();
      const submitter = makeSubmitter(store, { client, l1 });

      const summary = await submitter.runOnce();
      // The sweep is submitted, awaited to a receipt, and confirmed within the same poll.
      expect(summary.submitted).toBe(1);
      expect(summary.confirmed).toBe(1);
      // Undeployed -> batched through Multicall3.
      expect(l1.sendTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ to: MULTICALL3.toLowerCase() }),
        expect.objectContaining({ gasLimit: 100_000n }),
        { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n },
      );
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
    });
  });

  // A sweep only earns its subsidy when the subsidy manager drives it, so even a deployed SIPA is swept through
  // the manager — just without the Multicall3 wrapper the deploy leg needs.
  it('sweeps a deployed SIPA through the subsidy manager without Multicall3', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ deployed: true });
      const l1 = fakeL1TxUtils();

      await makeSubmitter(store, { client, l1 }).runOnce();

      expect(l1.sendTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ to: SUBSIDY_MANAGER.toString() }),
        expect.anything(),
        { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n },
      );
    });
  });

  it('sends with the same gas price used for profitability', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const gasPrice = { maxFeePerGas: 42n, maxPriorityFeePerGas: 7n };
      const l1 = fakeL1TxUtils({ gasPrice });

      await makeSubmitter(store, { l1 }).runOnce();

      expect(l1.sendTransaction).toHaveBeenCalledWith(expect.anything(), expect.anything(), gasPrice);
    });
  });

  it('deletes a target whose balance is zero without submitting', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ balance: 0n });
      const l1 = fakeL1TxUtils();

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
      const l1 = fakeL1TxUtils();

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
      // Top-up lands after the sweep: the leftover balance must not requeue a non-resweepable SIPA.
      const client = fakeClient({ deployed: true, swept: false, balanceAfter: 500n });
      const l1 = fakeL1TxUtils();

      const summary = await makeSubmitter(store, { client, l1 }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(summary.confirmed).toBe(1);
      expect(summary.deleted).toBe(1);
      await expect(store.getKnownSIPA(SIPA)).resolves.toMatchObject({ retiredAt: expect.any(Date) });
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
    });
  });

  it('defers a target whose pool is no longer in scope', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtils();

      await makeSubmitter(store, { l1, resolver: fakeResolver(false) }).runOnce();

      expect(l1.sendTransaction).not.toHaveBeenCalled();
      const target = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(target?.nextCheckAt).toBeDefined();
      expect(target?.lastReason).toBeUndefined();
    });
  });

  it('estimates the sweep at the price it is sent with, so the subsidy transfer is inside the gas limit', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient();
      const l1 = fakeL1TxUtils({ gasPrice: { maxFeePerGas: 7n, maxPriorityFeePerGas: 1n } });

      await makeSubmitter(store, { client, l1 }).runOnce();

      // The subsidy is quoted only above a gas-price floor, so an unpriced estimate takes the no-payout branch and
      // hands the sweep a limit it runs out of. The balance override is what lets the priced estimate run at all.
      const [request] = client.estimateGas.mock.calls[0] as [
        { gasPrice: bigint; stateOverride: Array<{ address: string; balance: bigint }> },
      ];
      expect(request.gasPrice).toBe(7n);
      expect(request.stateOverride).toEqual([{ address: SENDER.toString(), balance: maxUint256 }]);
    });
  });

  it('treats a simulation revert with a drained balance as terminal', async () => {
    await withStore(async store => {
      await seedTarget(store);
      // First balance read nonzero, simulation reverts, second read shows it was swept.
      const client = fakeClient({ balance: 1_000n, balanceAfter: 0n, estimateGas: new Error('execution reverted') });
      const l1 = fakeL1TxUtils();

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
      const client = fakeClient({ balance: 1_000n, estimateGas: new Error('execution reverted') });
      const l1 = fakeL1TxUtils();

      const summary = await makeSubmitter(store, { client, l1 }).runOnce();

      expect(summary.deferred).toBe(1);
      expect(summary.deleted).toBe(0);
      expect(l1.sendTransaction).not.toHaveBeenCalled();
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();
    });
  });

  it('drops a below-fee SIPA sweep after the Gateway reports its terminal custom error', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const simulationError = new Error('execution reverted') as Error & { cause: unknown };
      simulationError.cause = { data: { errorName: 'DepositGateway__DepositBelowFee' } };
      const client = fakeClient({ estimateGas: simulationError });

      const summary = await makeSubmitter(store, { client }).runOnce();

      expect(summary.deleted).toBe(1);
      expect(summary.deferred).toBe(0);
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
    });
  });

  it('drops a sweep after the portal reports the FPC funding cut floor', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const simulationError = new Error('execution reverted') as Error & { cause: unknown };
      simulationError.cause = { data: { errorName: 'OxidePortal__AmountNotAboveFpcFundingCut' } };
      const client = fakeClient({ estimateGas: simulationError });

      const summary = await makeSubmitter(store, { client }).runOnce();

      expect(summary.deleted).toBe(1);
      expect(summary.deferred).toBe(0);
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
    });
  });

  it('defers when an undecoded simulation message names a deposit-floor error', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ estimateGas: new Error('execution reverted: DepositGateway__DepositBelowFee') });

      const summary = await makeSubmitter(store, { client }).runOnce();

      expect(summary.deferred).toBe(1);
      expect(summary.deleted).toBe(0);
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();
    });
  });

  it('defers a target whose pool no longer pins the expected rollup version', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ rollupVersion: 5 });
      const l1 = fakeL1TxUtils();

      await makeSubmitter(store, { client, l1 }).runOnce();

      expect(l1.sendTransaction).not.toHaveBeenCalled();
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();
    });
  });

  it('defers when the broadcast fails', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtils({ sendError: new Error('rpc unavailable') });

      const summary = await makeSubmitter(store, { l1 }).runOnce();

      expect(summary.submitted).toBe(0);
      expect(summary.deferred).toBe(1);
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();
    });
  });

  it('defers an unprofitable sweep with a reason', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtils();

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
      const l1 = fakeL1TxUtils();
      const priceOracle = {
        weiToUSD: jest.fn((_wei: bigint) => Promise.reject(new Error('unused'))),
      };

      const summary = await makeSubmitter(store, {
        client,
        l1,
        priceOracle: priceOracle as unknown as ChainlinkPriceOracle,
      }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
      expect(priceOracle.weiToUSD).not.toHaveBeenCalled();
      expect(client.readContract).not.toHaveBeenCalledWith(expect.objectContaining({ functionName: 'depositFee' }));
    });
  });

  it('submits when the sender-funded deposit fee covers oracle-priced gas', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ depositFee: 2_000_000n });
      const l1 = fakeL1TxUtils();
      const config = makeConfig({ minProfit: 500_000n });

      const summary = await makeSubmitter(store, { client, l1, config, allowUnprofitable: false }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
    });
  });

  it('defers when oracle gas pricing makes the token reward unprofitable', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ depositFee: 2_000_000n });
      const l1 = fakeL1TxUtils();
      const priceOracle = fakePriceOracle({ usdPerWei: 3n });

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
      const l1 = fakeL1TxUtils();
      const config = makeConfig({ minProfit: 500_000n });

      await makeSubmitter(store, { client, l1, config, allowUnprofitable: false }).runOnce();

      expect(l1.sendTransaction).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
        maxFeePerGas: 15n,
        maxPriorityFeePerGas: 1n,
      });
    });
  });

  it('submits when fee plus subsidy clears the profit floor', async () => {
    await withStore(async store => {
      await seedTarget(store);
      // gas cost = 100_000 gas * 10 wei; fee + subsidy exceeds it without the unprofitable override.
      const client = fakeClient({ depositFee: 800_000n, depositSubsidy: 400_000n });
      const l1 = fakeL1TxUtils();
      const config = makeConfig({ minProfit: 100_000n });

      const summary = await makeSubmitter(store, { client, l1, config, allowUnprofitable: false }).runOnce();

      expect(summary.submitted).toBe(1);
    });
  });

  it('submits no more than batchSize targets in one batch', async () => {
    await withStore(async store => {
      const other = EthAddress.random();
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, l2LogId: '6:0xtx:0', sipa: other });
      await store.upsertPendingSIPASweep(SWEEP_TARGET);
      await store.upsertPendingSIPASweep({ sipa: other, token: TOKEN });
      const l1 = fakeL1TxUtils();

      const config = { ...makeConfig(), batchSize: 1 } as DepositSubmissionConfig;
      const summary = await makeSubmitter(store, { l1, config }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
      expect(l1.states.map(s => s.nonce)).toEqual([0]);
      expect(await store.listPendingSIPASweeps({ dueAt: new Date(NOW.getTime() + 1) })).toHaveLength(1);
    });
  });

  it('fills invalid candidate slots with later valid targets', async () => {
    await withStore(async store => {
      const invalid = EthAddress.fromString('0x0000000000000000000000000000000000000001');
      const validA = EthAddress.fromString('0x0000000000000000000000000000000000000002');
      const validB = EthAddress.fromString('0x0000000000000000000000000000000000000003');
      const invalidPool = EthAddress.random();
      await store.upsertKnownSIPA({
        ...KNOWN_SIPA,
        l2LogId: '5:0xtx:0',
        sipa: invalid,
        depositPool: invalidPool,
      });
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, l2LogId: '6:0xtx:0', sipa: validA });
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, l2LogId: '7:0xtx:0', sipa: validB });
      await store.upsertPendingSIPASweep({ sipa: invalid, token: TOKEN });
      await store.upsertPendingSIPASweep({ sipa: validA, token: TOKEN });
      await store.upsertPendingSIPASweep({ sipa: validB, token: TOKEN });
      const l1 = fakeL1TxUtils();
      const config = { ...makeConfig(), batchSize: 2 } as DepositSubmissionConfig;
      const resolver = {
        inScopePools: jest.fn(() =>
          Promise.resolve({
            match: (pool: EthAddress) => ({ inScope: !pool.equals(invalidPool) }),
          }),
        ),
      } as unknown as ResolverRegistryReader;

      const summary = await makeSubmitter(store, { l1, config, resolver }).runOnce();

      expect(summary.submitted).toBe(2);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(2);
    });
  });

  it('does not interleave another sender transaction inside a prepared deposit batch', async () => {
    await withStore(async store => {
      const first = EthAddress.fromString('0x0000000000000000000000000000000000000001');
      const second = EthAddress.fromString('0x0000000000000000000000000000000000000002');
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, l2LogId: '6:0xtx:0', sipa: first });
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, l2LogId: '7:0xtx:0', sipa: second });
      await store.upsertPendingSIPASweep({ sipa: first, token: TOKEN });
      await store.upsertPendingSIPASweep({ sipa: second, token: TOKEN });
      const secondEstimate = createDeferred<bigint>();
      const l1 = fakeL1TxUtils();
      const client = fakeClient();
      client.estimateGas.mockReset();
      client.estimateGas.mockResolvedValueOnce(100_000n).mockReturnValueOnce(secondEstimate.promise);
      const config = { ...makeConfig(), batchSize: 2 } as DepositSubmissionConfig;
      const submitter = makeSubmitter(store, { l1, client, config });

      const batch = submitter.runOnce();
      await waitFor(() => client.estimateGas.mock.calls.length === 2);
      await new Promise<void>(resolve => setImmediate(resolve));
      const interloper = l1.l1TxUtils.sendTransactionWithGasPrice(
        { to: '0x00000000000000000000000000000000000000ff', data: '0x' },
        { gasLimit: 21_000n },
        { maxFeePerGas: 10n, maxPriorityFeePerGas: 1n },
      );
      secondEstimate.resolve(100_000n);
      await Promise.all([batch, interloper]);

      const destinations = l1.sendTransaction.mock.calls.map(call => call[0].to?.toLowerCase());
      const depositIndices = destinations
        .map((destination, index) => (destination === MULTICALL3.toLowerCase() ? index : undefined))
        .filter((index): index is number => index !== undefined);
      expect(depositIndices).toHaveLength(2);
      expect(depositIndices[1] - depositIndices[0]).toBe(1);
    });
  });

  it('returns after broadcasting while transaction monitors remain pending', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const receipt = createDeferred<TransactionReceipt>();
      const l1 = fakeL1TxUtils({ settled: [receipt.promise] });
      const config = { ...makeConfig(), batchSize: 1 } as DepositSubmissionConfig;
      const submitter = makeSubmitter(store, { l1, config });
      let completed = false;

      const run = submitter.runOnce().then(() => {
        completed = true;
      });
      await waitFor(() => l1.sendTransaction.mock.calls.length === 1);

      try {
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(completed).toBe(true);
      } finally {
        receipt.resolve({ status: 'success' } as TransactionReceipt);
        await run;
        await waitForAsync(async () => (await store.getPendingSIPASweep(SWEEP_TARGET))?.lastCheckedAt !== undefined);
      }
    });
  });

  it('reports background monitor outcomes in the next run summary', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const receipt = createDeferred<TransactionReceipt>();
      const client = fakeClient({ balance: 1_000n, balanceAfter: 0n });
      const l1 = fakeL1TxUtils({ settled: [receipt.promise] });
      const submitter = makeSubmitter(store, { client, l1, config: makeConfig({ batchSize: 1 }) });

      const first = await submitter.runOnce();
      expect(first).toMatchObject({ submitted: 1, confirmed: 0, deleted: 0 });
      receipt.resolve({ status: 'success' } as TransactionReceipt);
      await waitForAsync(async () => (await store.getPendingSIPASweep(SWEEP_TARGET)) === undefined);

      const second = await submitter.runOnce();

      expect(first).toMatchObject({ submitted: 1, confirmed: 0, deleted: 0 });
      expect(second).toMatchObject({ submitted: 0, confirmed: 1, deleted: 1 });
    });
  });

  it('limits nonce-dropped retries and newly collected targets to one batchSize', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtils({ outcomes: ['timeout', 'success', 'success'] });
      const config = { ...makeConfig(), batchSize: 2 } as DepositSubmissionConfig;
      const submitter = makeSubmitter(store, { l1, config });

      await submitter.runOnce();

      const other = EthAddress.random();
      const third = EthAddress.random();
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, l2LogId: '6:0xtx:0', sipa: other });
      await store.upsertKnownSIPA({ ...KNOWN_SIPA, l2LogId: '7:0xtx:0', sipa: third });
      await store.upsertPendingSIPASweep({ sipa: other, token: TOKEN });
      await store.upsertPendingSIPASweep({ sipa: third, token: TOKEN });

      await submitter.runOnce();

      expect(l1.sendTransaction).toHaveBeenCalledTimes(3);
      expect(l1.states.map(s => s.nonce)).toEqual([0, 1, 2]);
      expect(await store.listPendingSIPASweeps({ dueAt: new Date(NOW.getTime() + 1) })).toHaveLength(1);
    });
  });

  it('drops a nonce-dropped target that is swept before the next batch', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ balance: 1_000n, balanceAfter: 0n });
      const l1 = fakeL1TxUtils({ outcomes: ['timeout', 'success'] });
      const config = { ...makeConfig(), batchSize: 2 } as DepositSubmissionConfig;
      const submitter = makeSubmitter(store, { client, l1, config });

      await submitter.runOnce();
      await submitter.runOnce();

      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
      expect(await store.getPendingSIPASweep(SWEEP_TARGET)).toBeUndefined();
    });
  });

  it('defers a nonce-dropped target that becomes unprofitable before the next batch', async () => {
    await withStore(async store => {
      await seedTarget(store);
      let usdPerWei = 1n;
      const priceOracle = {
        weiToUSD: (wei: bigint) => Promise.resolve(wei * usdPerWei),
      } as unknown as ChainlinkPriceOracle;
      const client = fakeClient({ depositFee: 2_000_000n });
      const l1 = fakeL1TxUtils({ outcomes: ['timeout'] });
      const config = { ...makeConfig(), batchSize: 2 } as DepositSubmissionConfig;
      const submitter = makeSubmitter(store, {
        client,
        l1,
        config,
        allowUnprofitable: false,
        priceOracle,
      });

      await submitter.runOnce();
      usdPerWei = 3n;
      await submitter.runOnce();

      const target = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(target?.lastReason).toBe('unprofitable');
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
    });
  });

  it('revalidates and retries a reverted target that remains available', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtils({ outcomes: ['reverted', 'success'] });
      const config = { ...makeConfig(), batchSize: 1 } as DepositSubmissionConfig;
      const submitter = makeSubmitter(store, { l1, config });

      await submitter.runOnce();
      await submitter.runOnce();

      expect(l1.sendTransaction).toHaveBeenCalledTimes(2);
      expect(await store.getPendingSIPASweep(SWEEP_TARGET)).toBeDefined();
    });
  });

  it('drops a reverted target only after revalidation shows that it is already done', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const client = fakeClient({ balance: 1_000n, balanceAfter: 0n });
      const l1 = fakeL1TxUtils({ outcome: 'reverted' });
      const config = { ...makeConfig(), batchSize: 1 } as DepositSubmissionConfig;
      const submitter = makeSubmitter(store, { client, l1, config });

      await submitter.runOnce();
      await submitter.runOnce();

      expect(client.balanceTokens).toHaveLength(2);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
      expect(await store.getPendingSIPASweep(SWEEP_TARGET)).toBeUndefined();
    });
  });

  it('re-sweeps when a top-up lands before the mined sweep is confirmed', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const dateProvider = new ManualDateProvider(NOW.getTime());
      // Balance still nonzero after the mined sweep: a top-up already landed. The target must survive.
      const client = fakeClient({ deployed: true });
      const l1 = fakeL1TxUtils();
      const submitter = makeSubmitter(store, { client, l1, dateProvider });

      const first = await submitter.runOnce();
      expect(first.submitted).toBe(1);
      expect(first.confirmed).toBe(1);
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();

      // Next poll sweeps the topped-up balance.
      dateProvider.advanceTimeMs(31_000);
      const second = await submitter.runOnce();
      expect(second.submitted).toBe(1);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(2);
    });
  });

  it('defers when the sweep tx reverted', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtils({ outcome: 'reverted' });

      const summary = await makeSubmitter(store, { l1 }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(summary.confirmed).toBe(0);
      expect(summary.deferred).toBe(1);
      const target = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(target?.nextCheckAt).toBeDefined();
    });
  });

  it('defers when the sweep tx expired unmined', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtils({ outcome: 'timeout' });

      const summary = await makeSubmitter(store, { l1 }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(summary.confirmed).toBe(0);
      expect(summary.deferred).toBe(1);
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeDefined();
    });
  });

  it('blocks a sanctioned SIPA and never broadcasts', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtils();
      const sweepOutcome = jest.fn();
      const telemetry = { sweepOutcome } as unknown as RelayerTelemetry;

      const summary = await makeSubmitter(store, { l1, sipaScreener: LISTED_SCREENER, telemetry }).runOnce();

      expect(summary.deleted).toBe(1);
      expect(summary.submitted).toBe(0);
      expect(l1.sendTransaction).not.toHaveBeenCalled();
      expect(sweepOutcome).toHaveBeenCalledWith('blocked');
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toBeUndefined();
      const blocked = await store.listBlockedSIPAs();
      expect(blocked.map(a => a.toString())).toContain(SIPA.toString());
    });
  });

  it('defers (keeps for retry) when sanctions screening errors', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtils();
      const sipaScreener: SipaScreener = { isSanctioned: () => Promise.reject(new Error('rpc down')) };

      const summary = await makeSubmitter(store, { l1, sipaScreener }).runOnce();

      expect(summary.deferred).toBe(1);
      expect(summary.deleted).toBe(0);
      expect(l1.sendTransaction).not.toHaveBeenCalled();
      const target = await store.getPendingSIPASweep(SWEEP_TARGET);
      expect(target?.lastReason).toBe('screening_error');
      expect(target?.nextCheckAt).toBeDefined();
    });
  });

  it('defers an unscreenable SIPA under its own defer reason', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtils();
      const sweepOutcome = jest.fn();
      const sipaScreener: SipaScreener = {
        isSanctioned: () => Promise.reject(new UnscreenableSipaError(SIPA, 'no funder was found')),
      };

      const summary = await makeSubmitter(store, {
        l1,
        sipaScreener,
        telemetry: { sweepOutcome } as unknown as RelayerTelemetry,
      }).runOnce();

      expect(summary.deferred).toBe(1);
      expect(l1.sendTransaction).not.toHaveBeenCalled();
      expect(sweepOutcome).toHaveBeenCalledWith('deferred', 'unscreenable');
      await expect(store.getPendingSIPASweep(SWEEP_TARGET)).resolves.toMatchObject({ lastReason: 'screening_error' });
    });
  });

  it('caps how many due targets one poll processes, leaving the rest for the next poll', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertPendingSIPASweep(SWEEP_TARGET);
      await store.upsertPendingSIPASweep(SWAP_SWEEP_TARGET);
      const l1 = fakeL1TxUtils();

      const summary = await makeSubmitter(store, { l1, maxSweepsPerPoll: 1 }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
    });
  });

  it('submits a sweep the screener passes', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const l1 = fakeL1TxUtils();

      const summary = await makeSubmitter(store, { l1, sipaScreener: CLEAN_SCREENER }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(l1.sendTransaction).toHaveBeenCalledTimes(1);
    });
  });

  it('screens the sipa and recovery address of the target', async () => {
    await withStore(async store => {
      await seedTarget(store);
      const isSanctioned = jest.fn<SipaScreener['isSanctioned']>().mockResolvedValue(false);

      await makeSubmitter(store, { l1: fakeL1TxUtils(), sipaScreener: { isSanctioned } }).runOnce();

      expect(isSanctioned).toHaveBeenCalledTimes(1);
      const input = isSanctioned.mock.calls[0][0];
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

      const summary = await makeSubmitter(store, { client, l1: fakeL1TxUtils() }).runOnce();

      expect(summary.submitted).toBe(1);
      expect(client.balanceTokens).toContain(SWAP_INPUT_TOKEN.toString().toLowerCase());
      expect(client.balanceTokens).not.toContain(TOKEN.toString().toLowerCase());
    });
  });

  it('sweeps with the target token', async () => {
    await withStore(async store => {
      await store.upsertKnownSIPA(KNOWN_SIPA);
      await store.upsertPendingSIPASweep(SWAP_SWEEP_TARGET);
      const l1 = fakeL1TxUtils();

      await makeSubmitter(store, { client: fakeClient({ deployed: true }), l1 }).runOnce();

      const data = l1.sendTransaction.mock.calls[0][0].data as Hex;
      expect(data.toLowerCase()).toContain(SWAP_INPUT_TOKEN.toString().slice(2).toLowerCase());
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
