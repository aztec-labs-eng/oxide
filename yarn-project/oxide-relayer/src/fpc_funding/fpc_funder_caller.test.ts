import { EthAddress } from '@aztec/foundation/eth-address';
import type { Logger } from '@aztec/foundation/log';

import { IFPCFunderAbi, OperationExecutorAbi } from '@oxide/l1-contracts';

import { describe, expect, it, jest } from '@jest/globals';
import {
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type TransactionRequestEIP1559,
  decodeFunctionData,
  maxUint256,
} from 'viem';

import { EXECUTOR_MIN_PAYOUT_CALLDATA_GAS } from '../l1/operation_executor.js';
import { LogRecorder } from '../log_recorder.js';
import type { ChainlinkPriceOracle } from '../price_oracle/chainlink_price_oracle.js';
import { FpcFunderCaller, type FpcFunderCallerConfig } from './fpc_funder_caller.js';

const SENDER = EthAddress.random().toString();
const FUNDER = EthAddress.random();
const EXECUTOR = EthAddress.random();
const TOKEN = EthAddress.random();

const BOUNTY = 10n ** 18n;

const identityOracle = {
  weiToUSD: (wei: bigint) => Promise.resolve(wei),
} as unknown as ChainlinkPriceOracle;

/** A revert shaped the way viem exposes a decoded custom error: the args sit on `cause.data`. */
function belowMinimumRevert(balance: bigint, minimum: bigint): Error {
  return Object.assign(new Error('The contract function "execute" reverted.'), {
    cause: { data: { errorName: 'FPCFunder__BalanceBelowMinimum', args: [balance, minimum] } },
  });
}

function buildCaller(
  overrides: {
    /** Simulated `execute` result. Reject to model a funder the call would revert on. */
    quote?: () => Promise<{ result: bigint }>;
    allowUnprofitable?: boolean;
    gasLimit?: bigint;
    maxFeePerGasCap?: bigint;
    logger?: Logger;
  } = {},
) {
  const quote = overrides.quote ?? (() => Promise.resolve({ result: BOUNTY }));
  const simulateContract = jest.fn((_args: unknown) => quote());

  const readContract = jest.fn((args: { functionName: string }) => {
    if (args.functionName === 'inputToken') {
      return Promise.resolve(TOKEN.toString());
    }
    return Promise.reject(new Error(`unexpected read ${args.functionName}`));
  });

  const send = jest.fn((_request: TransactionRequestEIP1559) =>
    Promise.resolve({
      txHash: `0x${'11'.repeat(32)}` as Hex,
      nonce: 0,
      settled: Promise.resolve({ status: 'success' } as TransactionReceipt),
    }),
  );
  const estimateGas = jest.fn((_request: { data: Hex }) => Promise.resolve(overrides.gasLimit ?? 100_000n));

  const client = {
    readContract,
    simulateContract,
    estimateGas,
    estimateFeesPerGas: jest.fn(() => Promise.resolve({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n })),
  } as unknown as PublicClient;
  const retries: boolean[] = [];
  const l1TxQueue: FpcFunderCallerConfig['l1TxQueue'] = {
    address: SENDER,
    enqueue: (submit, { retry = false } = {}) => {
      retries.push(retry);
      return submit(send);
    },
    maxFeePerGasCap: overrides.maxFeePerGasCap,
  };

  const caller = FpcFunderCaller.create({
    fpcFunder: FUNDER,
    executor: EXECUTOR,
    client,
    l1TxQueue,
    priceOracle: identityOracle,
    allowUnprofitable: overrides.allowUnprofitable ?? false,
    logger: overrides.logger,
  });

  return { caller, readContract, simulateContract, estimateGas, send, retries };
}

describe('FpcFunderCaller', () => {
  it('marks the next submission as a retry after a later expiry', async () => {
    let expire!: (error: Error) => void;
    const settled = new Promise<never>((_resolve, reject) => {
      expire = reject;
    });
    const { caller, send, retries } = buildCaller();
    const txHash = `0x${'11'.repeat(32)}` as Hex;
    send.mockResolvedValueOnce({ txHash, nonce: 0, settled });

    const run = caller.runOnce();
    const failure = expect(run).rejects.toThrow('transaction expired');
    await new Promise(resolve => setImmediate(resolve));
    expect(send).toHaveBeenCalledTimes(1);
    expire(new Error('transaction expired'));
    await failure;

    await caller.runOnce();
    expect(retries).toEqual([false, true]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('skips without estimating when the simulation reverts (below the fundable minimum)', async () => {
    const { caller, send, estimateGas } = buildCaller({
      quote: () => Promise.reject(new Error('FPCFunder__BalanceBelowMinimum')),
    });

    await caller.runOnce();

    expect(estimateGas).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('submits through the executor with the break-even floor as minPayout', async () => {
    // Identity oracle: break-even = gasLimit (the 100k estimate plus the `minPayout` calldata gas) x
    // maxFeePerGas (1). The 1e18 bounty is far above it.
    const { caller, send, simulateContract } = buildCaller();

    await caller.runOnce();

    expect(simulateContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: EXECUTOR.toString(), functionName: 'execute' }),
    );
    expect(send).toHaveBeenCalledTimes(1);
    const [request] = send.mock.calls[0];
    expect(request.to).toBe(EXECUTOR.toString());
    const decoded = decodeFunctionData({ abi: OperationExecutorAbi, data: request.data! });
    expect(decoded.functionName).toBe('execute');
    const [target, innerData, payoutToken, minPayout] = decoded.args as [string, Hex, string, bigint];
    expect(EthAddress.fromString(target).equals(FUNDER)).toBe(true);
    expect(decodeFunctionData({ abi: IFPCFunderAbi, data: innerData }).functionName).toBe('swapAndDepositAsFeeJuice');
    expect(EthAddress.fromString(payoutToken).equals(TOKEN)).toBe(true);
    expect(minPayout).toBe(100_000n + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS);
    expect(request.gas).toBe(100_000n + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS);
  });

  it('estimates gas against a zero floor', async () => {
    const { caller, estimateGas } = buildCaller();

    await caller.runOnce();

    expect(estimateGas).toHaveBeenCalledTimes(1);
    expect(estimateGas.mock.calls[0][0]).toMatchObject({ account: SENDER, to: EXECUTOR.toString() });
    const decoded = decodeFunctionData({ abi: OperationExecutorAbi, data: estimateGas.mock.calls[0][0].data });
    expect((decoded.args as [string, Hex, string, bigint])[3]).toBe(0n);
  });

  it('gives the sender a balance in the quote and the gas estimate, so an unfunded key can simulate', async () => {
    const { caller, simulateContract, estimateGas } = buildCaller();

    await caller.runOnce();

    const override = { stateOverride: [{ address: SENDER, balance: maxUint256 }] };
    expect(simulateContract).toHaveBeenCalledWith(expect.objectContaining(override));
    expect(estimateGas).toHaveBeenCalledWith(expect.objectContaining(override));
  });

  it('defers when the bounty is below the gas floor', async () => {
    // A 50k-unit bounty is below the ~100k break-even of the 100k-gas tx.
    const { caller, send } = buildCaller({
      quote: () => Promise.resolve({ result: 50_000n }),
    });

    await caller.runOnce();

    expect(send).not.toHaveBeenCalled();
  });

  it('defers when the max fee per gas is above the cap, even with allowUnprofitable', async () => {
    const { caller, send } = buildCaller({ maxFeePerGasCap: 0n, allowUnprofitable: true });

    await caller.runOnce();

    expect(send).not.toHaveBeenCalled();
  });

  it('submits when the max fee per gas equals the cap', async () => {
    const { caller, send } = buildCaller({ maxFeePerGasCap: 1n });

    await caller.runOnce();

    expect(send).toHaveBeenCalledTimes(1);
  });

  it('logs the balance and the minimum once, then at debug while both hold', async () => {
    const recorder = new LogRecorder();
    const { caller } = buildCaller({
      quote: () => Promise.reject(belowMinimumRevert(5n * 10n ** 17n, 5n * 10n ** 18n)),
      logger: recorder.logger('fpc-funder-caller'),
    });

    await caller.runOnce();
    await caller.runOnce();
    await caller.runOnce();

    const lines = recorder.lines.filter(line => line.event === 'fpc_funding_deferred');
    expect(lines.map(line => line.level)).toEqual(['info', 'debug', 'debug']);
    expect(lines[0].data).toMatchObject({
      cause: 'balance_below_minimum',
      balance: '500000000000000000',
      minimum: '5000000000000000000',
    });
    expect(lines[0].data?.error).toBeUndefined();
  });

  it('logs again when the balance moves below the same minimum', async () => {
    const recorder = new LogRecorder();
    let balance = 5n * 10n ** 17n;
    const { caller } = buildCaller({
      quote: () => Promise.reject(belowMinimumRevert(balance, 5n * 10n ** 18n)),
      logger: recorder.logger('fpc-funder-caller'),
    });

    await caller.runOnce();
    balance = 10n ** 18n;
    await caller.runOnce();
    await caller.runOnce();

    const lines = recorder.lines.filter(line => line.event === 'fpc_funding_deferred');
    expect(lines.map(line => line.level)).toEqual(['info', 'info', 'debug']);
  });

  it('logs the same balance again after an undecodable revert between two readings', async () => {
    const recorder = new LogRecorder();
    let quote: () => Promise<{ result: bigint }> = () =>
      Promise.reject(belowMinimumRevert(5n * 10n ** 17n, 5n * 10n ** 18n));
    const { caller } = buildCaller({ quote: () => quote(), logger: recorder.logger('fpc-funder-caller') });

    await caller.runOnce();
    quote = () => Promise.reject(new Error('connection refused'));
    await caller.runOnce();
    quote = () => Promise.reject(belowMinimumRevert(5n * 10n ** 17n, 5n * 10n ** 18n));
    await caller.runOnce();

    const lines = recorder.lines.filter(line => line.event === 'fpc_funding_deferred');
    expect(lines.map(line => line.level)).toEqual(['info', 'info', 'info']);
  });

  it('keeps an undecodable simulation revert at info on every cycle', async () => {
    const recorder = new LogRecorder();
    const { caller } = buildCaller({
      quote: () => Promise.reject(new Error('connection refused')),
      logger: recorder.logger('fpc-funder-caller'),
    });

    await caller.runOnce();
    await caller.runOnce();
    await caller.runOnce();

    const lines = recorder.lines.filter(line => line.event === 'fpc_funding_deferred');
    expect(lines.map(line => line.level)).toEqual(['info', 'info', 'info']);
    expect(lines[0].data).toMatchObject({ cause: 'simulation_reverted' });
  });

  it('logs the bounty floor once while the funder stays unprofitable', async () => {
    const recorder = new LogRecorder();
    let bounty = 50_000n;
    const { caller } = buildCaller({
      quote: () => Promise.resolve({ result: bounty }),
      logger: recorder.logger('fpc-funder-caller'),
    });

    await caller.runOnce();
    // The bounty ramps every block; the funder is still unprofitable, so the line stays at debug.
    bounty = 60_000n;
    await caller.runOnce();

    const lines = recorder.lines.filter(line => line.event === 'fpc_funding_deferred');
    expect(lines.map(line => line.level)).toEqual(['info', 'debug']);
    expect(lines[0].data).toMatchObject({ cause: 'unprofitable' });
  });

  it('submits a below-floor bounty with a zero minPayout when allowUnprofitable is set', async () => {
    const { caller, send } = buildCaller({
      quote: () => Promise.resolve({ result: 50_000n }),
      allowUnprofitable: true,
    });

    await caller.runOnce();

    expect(send).toHaveBeenCalledTimes(1);
    const [request] = send.mock.calls[0];
    const decoded = decodeFunctionData({ abi: OperationExecutorAbi, data: request.data! });
    expect((decoded.args as [string, Hex, string, bigint])[3]).toBe(0n);
  });
});
