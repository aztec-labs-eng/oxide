import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { type IL1TxStore, type L1TxRequest, type L1TxState, TxUtilsState } from '@aztec/ethereum/l1-tx-utils';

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
function fakeL1TxUtilsAndStore(
  gasPrice: GasPrice = { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n },
  estimateGasError?: Error,
) {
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

  const estimateGas = jest.fn((_account: string, _req: L1TxRequest) =>
    estimateGasError ? Promise.reject(estimateGasError) : Promise.resolve(100_000n),
  );

  const l1TxUtils = {
    sendTransactionWithGasPrice,
    monitor: jest.fn(() => new Promise<never>(() => undefined)),
    estimateGas,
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

  return { l1TxUtils, l1TxStore, sendTransaction: sendTransactionWithGasPrice, estimateGas, setStateOutcome };
}

function buildSubmitter(
  store: StateStore,
  overrides: {
    estimateGasError?: Error;
    config?: Partial<L1OperationsSubmissionConfig>;
    gasPrice?: GasPrice;
    allowUnprofitable?: boolean;
    maxFeePerGas?: bigint;
  } = {},
) {
  const l1 = fakeL1TxUtilsAndStore(overrides.gasPrice, overrides.estimateGasError);
  const submitter = new L1OperationSubmitter({
    executor: EXECUTOR,
    l1TxUtils: l1.l1TxUtils,
    l1TxStore: l1.l1TxStore,
    store,
    allowUnprofitable: overrides.allowUnprofitable ?? false,
    maxFeePerGas: overrides.maxFeePerGas,
    config: {
      retryBackoffMs: 0,
      maxRetries: 2,
      ...overrides.config,
    },
  });
  return { submitter, ...l1 };
}

describe('L1OperationSubmitter', () => {
  it('submits through the executor with minPayout pinned to 1', async () => {
    await withStore(async store => {
      const { submitter, sendTransaction } = buildSubmitter(store);
      const summary = await submitter.runOnce();
      expect(summary).toMatchObject({ submitted: 1, confirmed: 0, dropped: 0 });

      const request = sendTransaction.mock.calls[0][0];
      expect(request.to).toBe(EXECUTOR.toString());
      const decoded = decodeFunctionData({ abi: OperationExecutorAbi, data: request.data as Hex });
      expect(decoded.args).toEqual([
        TARGET.toChecksumString(),
        `0x${CALLDATA.toString('hex')}`,
        PAYOUT_TOKEN.toChecksumString(),
        1n,
      ]);
      await expect(store.getL1OperationTxLink(OPERATION_ID)).resolves.toBeDefined();
    });
  });

  it('estimates gas on the exact calldata it broadcasts', async () => {
    await withStore(async store => {
      const { submitter, sendTransaction, estimateGas } = buildSubmitter(store);
      await submitter.runOnce();

      const estimated = estimateGas.mock.calls[0][1] as { to: string; data: Hex };
      const request = sendTransaction.mock.calls[0][0];
      expect(estimated.to).toBe(request.to);
      expect(estimated.data).toBe(request.data);
    });
  });

  it('pins minPayout to 0 with allowUnprofitable, so zero-payout operations still execute', async () => {
    await withStore(async store => {
      const { submitter, sendTransaction } = buildSubmitter(store, { allowUnprofitable: true });
      await submitter.runOnce();

      const request = sendTransaction.mock.calls[0][0];
      expect(request.to).toBe(EXECUTOR.toString());
      const decoded = decodeFunctionData({ abi: OperationExecutorAbi, data: request.data as Hex });
      expect(decoded.args[3]).toBe(0n);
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

  it('defers on a reverting estimate and drops once the retry budget is spent', async () => {
    await withStore(async store => {
      const { submitter, sendTransaction } = buildSubmitter(store, {
        estimateGasError: new Error('execution reverted'),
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

  it('defers when the network gas price exceeds the operator ceiling, without burning an attempt', async () => {
    await withStore(async store => {
      const { submitter, sendTransaction } = buildSubmitter(store, {
        gasPrice: { maxFeePerGas: 100n, maxPriorityFeePerGas: 1n },
        maxFeePerGas: 50n,
      });
      await expect(submitter.runOnce()).resolves.toMatchObject({ deferred: 1 });
      await expect(store.getPendingL1Operation(OPERATION_ID)).resolves.toMatchObject({
        status: 'pending',
        attempts: 0,
        lastReason: 'gas_too_high',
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
