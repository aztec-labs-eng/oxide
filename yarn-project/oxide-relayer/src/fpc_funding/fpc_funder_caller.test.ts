import { EthAddress } from '@aztec/foundation/eth-address';

import { IFPCFunderAbi, OperationExecutorAbi } from '@oxide/l1-contracts';

import { type ChainlinkPriceOracle, EXECUTOR_MIN_PAYOUT_CALLDATA_GAS, type QueuedL1TxUtils } from '@atlatl/atlatl-js';
import { describe, expect, it, jest } from '@jest/globals';
import { type Hex, decodeFunctionData } from 'viem';

import { FpcFunderCaller } from './fpc_funder_caller.js';

const SENDER = EthAddress.random();
const FUNDER = EthAddress.random();
const EXECUTOR = EthAddress.random();
const TOKEN = EthAddress.random();

const BOUNTY = 10n ** 18n;

const identityOracle = {
  weiToUSD: (wei: bigint) => Promise.resolve(wei),
} as unknown as ChainlinkPriceOracle;

function buildCaller(
  overrides: {
    /** Simulated `execute` result. Reject to model a funder the call would revert on. */
    quote?: () => Promise<{ result: bigint }>;
    allowUnprofitable?: boolean;
    gasLimit?: bigint;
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

  const sendTransactionWithGasPrice = jest.fn((_request: unknown, _gas: unknown, _fee: unknown) =>
    Promise.resolve({ txHash: `0x${'11'.repeat(32)}` as Hex, state: { id: 0, nonce: 0 } }),
  );

  const l1TxUtils = {
    sendTransactionWithGasPrice,
    monitor: jest.fn(() => Promise.resolve()),
    estimateGas: jest.fn(() => Promise.resolve(overrides.gasLimit ?? 100_000n)),
    getGasPrice: jest.fn(() => Promise.resolve({ maxFeePerGas: 1n, maxPriorityFeePerGas: 1n })),
    getSenderAddress: () => SENDER,
    client: { readContract, simulateContract },
  } as unknown as QueuedL1TxUtils;

  const caller = FpcFunderCaller.create({
    fpcFunder: FUNDER,
    executor: EXECUTOR,
    l1TxUtils,
    priceOracle: identityOracle,
    allowUnprofitable: overrides.allowUnprofitable ?? false,
  });

  return { caller, readContract, simulateContract, sendTransactionWithGasPrice, l1TxUtils };
}

describe('FpcFunderCaller', () => {
  it('skips without estimating when the simulation reverts (below the fundable minimum)', async () => {
    const { caller, sendTransactionWithGasPrice, l1TxUtils } = buildCaller({
      quote: () => Promise.reject(new Error('FPCFunder__BalanceBelowMinimum')),
    });

    await caller.runOnce();

    expect((l1TxUtils.estimateGas as jest.Mock).mock.calls).toHaveLength(0);
    expect(sendTransactionWithGasPrice).not.toHaveBeenCalled();
  });

  it('submits through the executor with the break-even floor as minPayout', async () => {
    // Identity oracle: break-even = gasLimit (the 100k estimate plus the `minPayout` calldata gas) x
    // maxFeePerGas (1). The 1e18 bounty is far above it.
    const { caller, sendTransactionWithGasPrice, simulateContract, l1TxUtils } = buildCaller();

    await caller.runOnce();

    expect(simulateContract).toHaveBeenCalledWith(
      expect.objectContaining({ address: EXECUTOR.toString(), functionName: 'execute' }),
    );
    expect(sendTransactionWithGasPrice).toHaveBeenCalledTimes(1);
    const [request, gasConfig] = sendTransactionWithGasPrice.mock.calls[0] as unknown as [
      { to: string; data: Hex },
      { gasLimit: bigint },
    ];
    expect(request.to).toBe(EXECUTOR.toString());
    const decoded = decodeFunctionData({ abi: OperationExecutorAbi, data: request.data });
    expect(decoded.functionName).toBe('execute');
    const [target, innerData, payoutToken, minPayout] = decoded.args as [string, Hex, string, bigint];
    expect(EthAddress.fromString(target).equals(FUNDER)).toBe(true);
    expect(decodeFunctionData({ abi: IFPCFunderAbi, data: innerData }).functionName).toBe('swapAndDepositAsFeeJuice');
    expect(EthAddress.fromString(payoutToken).equals(TOKEN)).toBe(true);
    expect(minPayout).toBe(100_000n + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS);
    expect(gasConfig.gasLimit).toBe(100_000n + EXECUTOR_MIN_PAYOUT_CALLDATA_GAS);
    expect(l1TxUtils.monitor as jest.Mock).toHaveBeenCalledTimes(1);
  });

  it('estimates gas against a zero floor', async () => {
    const { caller, l1TxUtils } = buildCaller();

    await caller.runOnce();

    const estimateCalls = (l1TxUtils.estimateGas as jest.Mock).mock.calls as unknown as [string, { data: Hex }][];
    expect(estimateCalls).toHaveLength(1);
    const decoded = decodeFunctionData({ abi: OperationExecutorAbi, data: estimateCalls[0][1].data });
    expect((decoded.args as [string, Hex, string, bigint])[3]).toBe(0n);
  });

  it('defers when the bounty is below the gas floor', async () => {
    // A 50k-unit bounty is below the ~100k break-even of the 100k-gas tx.
    const { caller, sendTransactionWithGasPrice } = buildCaller({
      quote: () => Promise.resolve({ result: 50_000n }),
    });

    await caller.runOnce();

    expect(sendTransactionWithGasPrice).not.toHaveBeenCalled();
  });

  it('submits a below-floor bounty with a zero minPayout when allowUnprofitable is set', async () => {
    const { caller, sendTransactionWithGasPrice } = buildCaller({
      quote: () => Promise.resolve({ result: 50_000n }),
      allowUnprofitable: true,
    });

    await caller.runOnce();

    expect(sendTransactionWithGasPrice).toHaveBeenCalledTimes(1);
    const [request] = sendTransactionWithGasPrice.mock.calls[0] as unknown as [{ to: string; data: Hex }];
    const decoded = decodeFunctionData({ abi: OperationExecutorAbi, data: request.data });
    expect((decoded.args as [string, Hex, string, bigint])[3]).toBe(0n);
  });
});
