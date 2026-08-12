import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { type IL1TxStore, type L1TxRequest, type L1TxState, TxUtilsState } from '@aztec/ethereum/l1-tx-utils';

import type { PriceOracle } from '@oxide/atlatl-oxide/types.js';
import { OperationExecutorAbi } from '@oxide/l1-contracts';

import type { QueuedL1TxUtils } from '@atlatl/atlatl-js';
import { describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { type Hex, decodeFunctionData } from 'viem';

import type { L1OperationsSubmissionConfig } from '../cli/config.js';
import { openSqliteStateStore } from '../state/sqlite_store.js';
import { TEST_RELAYER_DEPLOYMENT } from '../state/test_fixtures.js';
import type { PendingL1Operation, StateStore } from '../state/types.js';
import { L1OperationSubmitter } from './submitter.js';

const SENDER = EthAddress.random();
const EXECUTOR = EthAddress.random();
const TARGET = EthAddress.random();
const PAYOUT_TOKEN = EthAddress.random();
const CALLDATA = Buffer.from('deadbeef', 'hex');
const OPERATION_ID = `0x${'ab'.repeat(32)}` as Hex;
const PAYOUT = 500_000n;

const OPERATION: PendingL1Operation = {
  operationId: OPERATION_ID,
  sipaBroadcaster: AztecAddress.fromBigIntUnsafe(7n),
  l2TxHash: '0xl2tx',
  l2BlockNumber: 5n,
  target: TARGET,
  payoutToken: PAYOUT_TOKEN,
  calldata: CALLDATA,
  status: 'pending',
  attempts: 0,
};

interface GasPrice {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/** Drives both the QueuedL1TxUtils calls and the IL1TxStore that backs reconcile reads. */
function fakeL1TxUtilsAndStore(gasPrice: GasPrice = { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }) {
  let nextId = 0;
  const states = new Map<number, L1TxState>();

  const sendTransactionWithGasPrice = jest.fn(
    (request: L1TxRequest, gasConfig?: { gasLimit?: bigint }, fee?: GasPrice) => {
      const id = nextId++;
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
        nonce: id,
        sentAtL1Ts: new Date(),
        lastSentAtL1Ts: new Date(),
        blobInputs: undefined,
      };
      states.set(id, state);
      return Promise.resolve({ txHash, state });
    },
  );

  const l1TxUtils = {
    sendTransactionWithGasPrice,
    monitor: jest.fn(() => new Promise<never>(() => undefined)),
    estimateGas: jest.fn(() => Promise.resolve(100_000n)),
    getGasPrice: jest.fn(() => Promise.resolve(gasPrice)),
    getSenderAddress: () => SENDER,
  } as unknown as QueuedL1TxUtils;

  const l1TxStore = {
    loadState: jest.fn((_a: string, id: number) => Promise.resolve(states.get(id))),
  } as unknown as IL1TxStore;

  const setStateOutcome = (id: number, status: TxUtilsState, receipt?: { status: 'success' | 'reverted' }) => {
    const state = states.get(id)!;
    state.status = status;
    if (receipt) {
      state.receipt = receipt as L1TxState['receipt'];
    }
  };

  return { l1TxUtils, l1TxStore, sendTransaction: sendTransactionWithGasPrice, setStateOutcome };
}

const identityOracle: PriceOracle = {
  getGasCost: (gas: bigint) => Promise.resolve(gas),
  getBaseFee: () => Promise.resolve(0n),
  getNativeTokenPrice: (value: bigint) => Promise.resolve(value),
  getTokenPrice: (_token: EthAddress, value: bigint) => Promise.resolve(value),
  getTokenAmountForNative: (_token: EthAddress, nativeValue: bigint, _roundUp: boolean) => Promise.resolve(nativeValue),
};

function buildSubmitter(
  store: StateStore,
  overrides: {
    quote?: () => Promise<{ result: bigint }>;
    config?: Partial<L1OperationsSubmissionConfig>;
    gasPrice?: GasPrice;
    /** Account nonces for the NOT_MINED mempool check; defaults model a genuinely dropped tx (nonce free). */
    latestNonce?: number;
    pendingNonce?: number;
  } = {},
) {
  const l1 = fakeL1TxUtilsAndStore(overrides.gasPrice);
  const quote = overrides.quote ?? (() => Promise.resolve({ result: PAYOUT }));
  const simulateContract = jest.fn((_args: unknown) => quote());
  const getTransactionCount = jest.fn(({ blockTag }: { blockTag: 'latest' | 'pending' }) =>
    Promise.resolve(blockTag === 'latest' ? (overrides.latestNonce ?? 0) : (overrides.pendingNonce ?? 0)),
  );
  (l1.l1TxUtils as unknown as { client: unknown }).client = { simulateContract, getTransactionCount };
  const submitter = new L1OperationSubmitter({
    executor: EXECUTOR,
    l1TxUtils: l1.l1TxUtils,
    l1TxStore: l1.l1TxStore,
    store,
    priceOracle: identityOracle,
    allowUnprofitable: false,
    config: {
      retryBackoffMs: 0,
      maxRetries: 2,
      ...overrides.config,
    },
  });
  return { submitter, ...l1, simulateContract };
}

describe('L1OperationSubmitter', () => {
  it('submits with break-even pinned as minPayout', async () => {
    await withStore(async store => {
      const { submitter, sendTransaction, simulateContract } = buildSubmitter(store);
      const summary = await submitter.runOnce();
      expect(summary).toMatchObject({ submitted: 1, confirmed: 0, dropped: 0 });

      expect(simulateContract).toHaveBeenCalledWith(
        expect.objectContaining({ address: EXECUTOR.toString(), functionName: 'execute' }),
      );
      const request = sendTransaction.mock.calls[0][0];
      expect(request.to).toBe(EXECUTOR.toString());
      const decoded = decodeFunctionData({ abi: OperationExecutorAbi, data: request.data as Hex });
      // Identity oracle: break-even = gasLimit (100k) x maxFeePerGas (1) in token units.
      expect(decoded.args).toEqual([
        TARGET.toChecksumString(),
        `0x${CALLDATA.toString('hex')}`,
        PAYOUT_TOKEN.toChecksumString(),
        100_000n,
      ]);
      await expect(store.getL1OperationTxLink(OPERATION_ID)).resolves.toBeDefined();
    });
  });

  it('marks the operation executed once its tx mines successfully', async () => {
    await withStore(async store => {
      const { submitter, setStateOutcome } = buildSubmitter(store);
      await submitter.runOnce();
      setStateOutcome(0, TxUtilsState.MINED, { status: 'success' });

      const summary = await submitter.runOnce();
      expect(summary).toMatchObject({ confirmed: 1, submitted: 0 });
      await expect(store.getPendingL1Operation(OPERATION_ID)).resolves.toMatchObject({ status: 'executed' });
      await expect(store.getL1OperationTxLink(OPERATION_ID)).resolves.toBeUndefined();
      await expect(store.listPendingL1Operations()).resolves.toHaveLength(0);
    });
  });

  it('defers on a reverting quote and drops once the retry budget is spent', async () => {
    await withStore(async store => {
      const { submitter, sendTransaction } = buildSubmitter(store, {
        quote: () => Promise.reject(new Error('execution reverted')),
      });

      await expect(submitter.runOnce()).resolves.toMatchObject({ deferred: 1, dropped: 0 });
      await expect(store.getPendingL1Operation(OPERATION_ID)).resolves.toMatchObject({
        status: 'pending',
        attempts: 1,
        lastReason: 'simulation_reverted',
      });

      await expect(submitter.runOnce()).resolves.toMatchObject({ dropped: 1 });
      await expect(store.getPendingL1Operation(OPERATION_ID)).resolves.toMatchObject({ status: 'dropped' });
      expect(sendTransaction).not.toHaveBeenCalled();
    });
  });

  it('holds the link while a NOT_MINED tx still occupies its nonce in the mempool', async () => {
    await withStore(async store => {
      // Nonce 0 is unconsumed on-chain but a tx for it is still pending.
      const { submitter, sendTransaction, setStateOutcome } = buildSubmitter(store, {
        latestNonce: 0,
        pendingNonce: 1,
      });
      await submitter.runOnce();
      expect(sendTransaction).toHaveBeenCalledTimes(1);

      // A cancellation that failed to send records NOT_MINED while the original is still live; re-sending now
      // would stack a duplicate execute at the next nonce.
      setStateOutcome(0, TxUtilsState.NOT_MINED);
      await expect(submitter.runOnce()).resolves.toMatchObject({ submitted: 0, dropped: 0 });

      expect(sendTransaction).toHaveBeenCalledTimes(1);
      await expect(store.getL1OperationTxLink(OPERATION_ID)).resolves.toBeDefined();
      await expect(store.getPendingL1Operation(OPERATION_ID)).resolves.toMatchObject({ status: 'pending' });
    });
  });

  it('keeps submitting other operations while one is held on a stuck nonce', async () => {
    await withStore(async store => {
      const { submitter, sendTransaction, setStateOutcome } = buildSubmitter(store, {
        latestNonce: 0,
        pendingNonce: 1,
      });
      await submitter.runOnce();
      expect(sendTransaction).toHaveBeenCalledTimes(1);
      setStateOutcome(0, TxUtilsState.NOT_MINED);

      const otherId = `0x${'cd'.repeat(32)}` as Hex;
      await store.upsertPendingL1Operation({ ...OPERATION, operationId: otherId });

      // The stuck operation holds its link; the unrelated one is submitted as usual.
      await expect(submitter.runOnce()).resolves.toMatchObject({ submitted: 1, dropped: 0 });
      expect(sendTransaction).toHaveBeenCalledTimes(2);
      await expect(store.getL1OperationTxLink(OPERATION_ID)).resolves.toBeDefined();
      await expect(store.getL1OperationTxLink(otherId)).resolves.toBeDefined();
    });
  });

  it('re-sends once a NOT_MINED tx has dropped out of the mempool', async () => {
    await withStore(async store => {
      const { submitter, sendTransaction, setStateOutcome } = buildSubmitter(store);
      await submitter.runOnce();
      setStateOutcome(0, TxUtilsState.NOT_MINED);

      await expect(submitter.runOnce()).resolves.toMatchObject({ submitted: 1 });
      expect(sendTransaction).toHaveBeenCalledTimes(2);
    });
  });

  it('defers an operation below the payout floor without burning an attempt', async () => {
    await withStore(async store => {
      // Break-even (100k gas x 10^13 wei) far exceeds the 500k-unit payout.
      const { submitter, sendTransaction } = buildSubmitter(store, {
        gasPrice: { maxFeePerGas: 10n ** 13n, maxPriorityFeePerGas: 1n },
      });
      await expect(submitter.runOnce()).resolves.toMatchObject({ deferred: 1 });
      await expect(store.getPendingL1Operation(OPERATION_ID)).resolves.toMatchObject({
        status: 'pending',
        attempts: 0,
        lastReason: 'unprofitable',
      });
      expect(sendTransaction).not.toHaveBeenCalled();
    });
  });
});

async function withStore(fn: (store: StateStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oxide-relayer-l1-op-submit-'));
  const store = await openSqliteStateStore(path.join(dir, 'state.sqlite3'), TEST_RELAYER_DEPLOYMENT);
  try {
    await store.upsertPendingL1Operation(OPERATION);
    await fn(store);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
