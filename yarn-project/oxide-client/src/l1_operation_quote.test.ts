import { OperationExecutorBytecode } from '@oxide/l1-contracts';
import { MAX_PRIORITY_FEE_WEI } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { describe, expect, it, jest } from '@jest/globals';
import type { Address, Hex, PublicClient } from 'viem';

import { priceFeedForChainId } from './eth_usd_price_feed.js';
import {
  SIMULATED_SENDER_BALANCE,
  estimateL1OperationFeeValues,
  quoteL1Operation,
  quoteL1OperationGas,
  readOperationExecutorKind,
  simulateL1Operation,
} from './l1_operation_quote.js';

const EXECUTOR = '0x00000000000000000000000000000000000000e1' as Address;
const SENDER = '0x00000000000000000000000000000000000000a1' as Address;
const ESCROW = '0x00000000000000000000000000000000000000c1' as Address;
const OPERATION = {
  target: '0x00000000000000000000000000000000000000b1',
  calldata: '0x1234',
  payoutToken: '0x00000000000000000000000000000000000000d1',
} as const;
const FEE_VALUES = { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 100_000_000n };
const BASE_FEE = 1_500_000_000n;
const PRIORITY_FEE = 100_000_000n;
const USD_PER_ETH = 3_000n * 10n ** 8n;
const L1_TIMESTAMP = 1_700_000_000n;

/**
 * Runtime code of a `minPayout` executor, the same on mainnet at 0xe883686d9EC4E0430f2233A6BF12B2D226a39e19 and on
 * Sepolia at 0x32f26D627cbFC864749258755916c78CF5587DeD.
 */
const MIN_PAYOUT_EXECUTOR_RUNTIME =
  '0x608060405234801561000f575f5ffd5b5060043610610029575f3560e01c806395ddc0eb1461002d575b5f5ffd5b61004061003b366004610435565b610052565b60405190815260200160405180910390f35b5f61005b6101dd565b6040516370a0823160e01b81525f906001600160a01b038516906370a08231906100899030906004016104cd565b602060405180830381865afa1580156100a4573d5f5f3e3d5ffd5b505050506040513d601f19601f820116820180604052508101906100c891906104e1565b90506101098787878080601f0160208091040260200160405190810160405280939291908181526020018383808284375f9201919091525061020092505050565b506040516370a0823160e01b815281906001600160a01b038616906370a08231906101389030906004016104cd565b602060405180830381865afa158015610153573d5f5f3e3d5ffd5b505050506040513d601f19601f8201168201806040525081019061017791906104e1565b61018191906104f8565b91508183808210156101b457604051633ab5a87560e11b8152600481019290925260248201526044015b60405180910390fd5b506101cb90506001600160a01b0385163384610216565b506101d4610247565b95945050505050565b6101e5610256565b6101fe60016101f86101f561027c565b90565b906102a0565b565b606061020d83835f6102a7565b90505b92915050565b610223838383600161036b565b6102425782604051635274afe760e01b81526004016101ab91906104cd565b505050565b6101fe5f6101f86101f561027c565b61025e6103cd565b156101fe57604051633ee5aeb560e01b815260040160405180910390fd5b7f9b779b17422d0df92223018b32b4d1fa46e071723d6817e2486d003becc55f0090565b80825d5050565b6060814710156102d35760405163cf47918160e01b8152476004820152602481018390526044016101ab565b5f6102df8584866103e5565b905080801561030057505f3d118061030057505f856001600160a01b03163b115b156103155761030d6103fa565b915050610364565b80156103365784604051639996b31560e01b81526004016101ab91906104cd565b3d1561034957610344610413565b610362565b60405163d6bda27560e01b815260040160405180910390fd5b505b9392505050565b60405163a9059cbb60e01b5f8181526001600160a01b038616600452602485905291602083604481808b5af1925060015f511483166103c15783831516156103b5573d5f823e3d81fd5b5f873b113d1516831692505b60405250949350505050565b5f6103e06103dc6101f561027c565b5c90565b905090565b5f5f5f83516020850186885af1949350505050565b6040513d81523d5f602083013e3d602001810160405290565b6040513d5f823e3d81fd5b6001600160a01b0381168114610432575f5ffd5b50565b5f5f5f5f5f60808688031215610449575f5ffd5b85356104548161041e565b945060208601356001600160401b0381111561046e575f5ffd5b8601601f8101881361047e575f5ffd5b80356001600160401b03811115610493575f5ffd5b8860208284010111156104a4575f5ffd5b6020919091019450925060408601356104bc8161041e565b949793965091946060013592915050565b6001600160a01b0391909116815260200190565b5f602082840312156104f1575f5ffd5b5051919050565b8181038181111561021057634e487b7160e01b5f52601160045260245ffdfea26469706673582212205c0f0656f958d6432a784ba6b647388c61ca98699254a0bccdbc64f1a153c7a164736f6c634300081e0033';

interface FakeClientOptions {
  priorityFee?: bigint;
  baseFee?: bigint;
  usdPerEth?: bigint;
  code?: Hex;
}

function fakeClient(call: Record<string, unknown>, options: FakeClientOptions = {}) {
  const {
    priorityFee = PRIORITY_FEE,
    baseFee = BASE_FEE,
    usdPerEth = USD_PER_ETH,
    code = OperationExecutorBytecode,
  } = options;
  const simulateBlocks = jest.fn((_args: unknown) => Promise.resolve([{ calls: [call] }]));
  const getBlock = jest.fn((_args: unknown) =>
    Promise.resolve({ number: 100n, baseFeePerGas: baseFee, timestamp: L1_TIMESTAMP }),
  );
  const getCode = jest.fn((_args: unknown) => Promise.resolve(code));
  const estimateMaxPriorityFeePerGas = jest.fn(() => Promise.resolve(priorityFee));
  const readContract = jest.fn((_args: unknown) => Promise.resolve([1n, usdPerEth, 0n, L1_TIMESTAMP, 1n] as const));
  const client = {
    simulateBlocks,
    getBlock,
    getCode,
    estimateMaxPriorityFeePerGas,
    readContract,
  } as unknown as PublicClient;
  return { client, simulateBlocks, getBlock, getCode, readContract };
}

describe('readOperationExecutorKind', () => {
  it('reads a gasCost executor', async () => {
    const { client, getCode } = fakeClient({});
    await expect(readOperationExecutorKind(client, EXECUTOR)).resolves.toBe('gasCost');
    expect(getCode).toHaveBeenCalledWith({ address: EXECUTOR });
  });

  it('reads a deployed minPayout executor', async () => {
    const { client } = fakeClient({}, { code: MIN_PAYOUT_EXECUTOR_RUNTIME });
    await expect(readOperationExecutorKind(client, EXECUTOR)).resolves.toBe('minPayout');
  });

  it('throws for an address without code', async () => {
    const { client } = fakeClient({}, { code: '0x' });
    await expect(readOperationExecutorKind(client, EXECUTOR)).rejects.toThrow('does not dispatch exactly one');
  });

  it('throws for code that dispatches both selectors', async () => {
    const both = `${MIN_PAYOUT_EXECUTOR_RUNTIME}${OperationExecutorBytecode.slice(2)}` as Hex;
    const { client } = fakeClient({}, { code: both });
    await expect(readOperationExecutorKind(client, EXECUTOR)).rejects.toThrow('does not dispatch exactly one');
  });

  it('ignores a selector that is not at a byte boundary', async () => {
    const { client } = fakeClient({}, { code: '0x06395ddc0eb0' });
    await expect(readOperationExecutorKind(client, EXECUTOR)).rejects.toThrow('does not dispatch exactly one');
  });
});

describe('estimateL1OperationFeeValues', () => {
  it('adds the headroom to the latest base fee, then the tip', async () => {
    const { client, getBlock } = fakeClient({});
    const feeValues = await estimateL1OperationFeeValues(client);
    expect(getBlock).toHaveBeenCalledWith({ blockTag: 'latest' });
    expect(feeValues).toEqual({ maxFeePerGas: 3_100_000_000n, maxPriorityFeePerGas: PRIORITY_FEE });
  });

  it('prices a given quote block without reading the latest block', async () => {
    const { client, getBlock } = fakeClient({});
    const feeValues = await estimateL1OperationFeeValues(client, { number: 99n, baseFeePerGas: 1_000_000_000n });
    expect(getBlock).not.toHaveBeenCalled();
    expect(feeValues.maxFeePerGas).toBe(2_100_000_000n);
  });

  it('throws on a block without a base fee', async () => {
    const { client } = fakeClient({});
    await expect(estimateL1OperationFeeValues(client, { number: 99n, baseFeePerGas: null })).rejects.toThrow(
      'L1 block 99 has no base fee',
    );
  });

  it('signs a tip below the cap as it is', async () => {
    const feeValues = await estimateL1OperationFeeValues(
      fakeClient({}, { priorityFee: MAX_PRIORITY_FEE_WEI - 1n }).client,
    );
    expect(feeValues.maxPriorityFeePerGas).toBe(MAX_PRIORITY_FEE_WEI - 1n);
  });

  it('caps the tip at the max priority fee', async () => {
    const feeValues = await estimateL1OperationFeeValues(fakeClient({}, { priorityFee: 5_000_000_000n }).client);
    expect(feeValues.maxPriorityFeePerGas).toBe(MAX_PRIORITY_FEE_WEI);
    expect(feeValues.maxFeePerGas).toBe(2n * BASE_FEE + MAX_PRIORITY_FEE_WEI);
  });

  it("adds relayer v2's default headroom for a minPayout executor", async () => {
    const feeValues = await estimateL1OperationFeeValues(fakeClient({}).client, undefined, 'minPayout');
    expect(feeValues).toEqual({ maxFeePerGas: 1_693_750_000n, maxPriorityFeePerGas: PRIORITY_FEE });
  });

  it('rounds the minPayout headroom down', async () => {
    const { client } = fakeClient({});
    const quoteBlock = { number: 99n, baseFeePerGas: 1_000_000_001n };
    const feeValues = await estimateL1OperationFeeValues(client, quoteBlock, 'minPayout');
    expect(feeValues.maxFeePerGas).toBe(1_062_500_001n + PRIORITY_FEE);
  });
});

describe('simulateL1Operation', () => {
  it('simulates the executor call with no gas cost at the latest base fee, with the sender funded and the extra state', async () => {
    const { client, simulateBlocks } = fakeClient({ status: 'success', result: 7n, gasUsed: 90_000n, logs: [] });
    const extra = [{ address: ESCROW, balance: 1n }];
    const result = await simulateL1Operation(client, {
      executor: EXECUTOR,
      sender: SENDER,
      operation: OPERATION,
      feeValues: FEE_VALUES,
      minPayout: 5n,
      stateOverrides: extra,
    });
    expect(result).toEqual({
      status: 'success',
      result: 7n,
      gasUsed: 90_000n,
      logs: [],
      blockNumber: 100n,
      baseFeePerGas: BASE_FEE,
      gasToCover: 90_768n,
    });

    const [request] = simulateBlocks.mock.calls[0] as [Record<string, any>];
    expect(request.blockNumber).toBe(100n);
    expect(request.traceTransfers).toBe(true);
    expect(request.validation).toBe(true);
    const [block] = request.blocks;
    expect(block.blockOverrides).toEqual({ baseFeePerGas: BASE_FEE });
    expect(block.stateOverrides).toEqual([{ address: SENDER, balance: SIMULATED_SENDER_BALANCE }, ...extra]);
    expect(block.calls[0]).toMatchObject({
      to: EXECUTOR,
      functionName: 'execute',
      args: [OPERATION.target, OPERATION.calldata, OPERATION.payoutToken, 5n, 0n, 0n],
      from: SENDER,
      ...FEE_VALUES,
    });
  });

  it('simulates the four-argument call on a minPayout executor and pads one argument', async () => {
    const { client, simulateBlocks } = fakeClient({ status: 'success', result: 7n, gasUsed: 90_000n, logs: [] });
    const result = await simulateL1Operation(client, {
      executor: EXECUTOR,
      executorKind: 'minPayout',
      sender: SENDER,
      operation: OPERATION,
      feeValues: FEE_VALUES,
      minPayout: 5n,
    });
    expect(result).toMatchObject({ status: 'success', gasToCover: 90_384n });
    const [request] = simulateBlocks.mock.calls[0] as [Record<string, any>];
    expect(request.blocks[0].calls[0]).toMatchObject({
      to: EXECUTOR,
      functionName: 'execute',
      args: [OPERATION.target, OPERATION.calldata, OPERATION.payoutToken, 5n],
    });
  });

  it('simulates on a given quote block at its base fee', async () => {
    const { client, simulateBlocks, getBlock } = fakeClient({ status: 'success', result: 7n, gasUsed: 90_000n });
    const quoteBlock = { number: 99n, baseFeePerGas: 1_000_000_000n };
    await simulateL1Operation(client, {
      executor: EXECUTOR,
      sender: SENDER,
      operation: OPERATION,
      feeValues: FEE_VALUES,
      quoteBlock,
    });
    expect(getBlock).not.toHaveBeenCalled();
    const [request] = simulateBlocks.mock.calls[0] as [Record<string, any>];
    expect(request.blockNumber).toBe(99n);
    expect(request.blocks[0].blockOverrides).toEqual({ baseFeePerGas: 1_000_000_000n });
  });

  it('returns a failed call as a failure', async () => {
    const error = new Error('reverted');
    const { client } = fakeClient({ status: 'failure', error });
    const result = await simulateL1Operation(client, {
      executor: EXECUTOR,
      sender: SENDER,
      operation: OPERATION,
      feeValues: FEE_VALUES,
    });
    expect(result).toEqual({ status: 'failure', error });
  });
});

describe('quoteL1Operation', () => {
  const args = {
    executor: EXECUTOR,
    sender: SENDER,
    operation: OPERATION,
    payout: 9n,
    ethUsdFeed: priceFeedForChainId(1n).toString() as Address,
  };
  const call = { status: 'success', result: 9n, gasUsed: 120_000n, logs: [] };

  it('requires the payout in the simulation and prices its gas at the base fee plus the tip', async () => {
    const { client, simulateBlocks, readContract } = fakeClient(call);
    const quote = await quoteL1Operation(client, args);

    const [request] = simulateBlocks.mock.calls[0] as [Record<string, any>];
    expect(request.blocks[0].calls[0].args[3]).toBe(9n);
    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ address: args.ethUsdFeed }));
    // 120,768 gas to cover at 1.6 gwei and 3,000 USD/ETH; the 3.1 gwei fee ceiling does not price it.
    expect(quote).toEqual({
      maxFeePerGas: 3_100_000_000n,
      maxPriorityFeePerGas: PRIORITY_FEE,
      gasUsed: 120_000n,
      baseFeePerGas: BASE_FEE,
      usdPerEth: USD_PER_ETH,
      executorKind: 'gasCost',
      minPayout: 579_686_400_000_000_000n,
    });
  });

  it('quotes a minPayout executor as relayer v2 does: the gas at the fee ceiling of its default headroom', async () => {
    const { client, simulateBlocks } = fakeClient(call, { code: MIN_PAYOUT_EXECUTOR_RUNTIME });
    const quote = await quoteL1Operation(client, args);

    const [request] = simulateBlocks.mock.calls[0] as [Record<string, any>];
    expect(request.blocks[0].calls[0].args).toEqual([OPERATION.target, OPERATION.calldata, OPERATION.payoutToken, 9n]);
    // relayer/v2.0.0's own quote: 120,384 gas at 1.69375 gwei and 3,000 USD/ETH.
    expect(quote).toEqual({
      maxFeePerGas: 1_693_750_000n,
      maxPriorityFeePerGas: PRIORITY_FEE,
      gasUsed: 120_000n,
      baseFeePerGas: BASE_FEE,
      usdPerEth: USD_PER_ETH,
      executorKind: 'minPayout',
      minPayout: 611_701_200_000_000_000n,
    });
  });

  it('rounds the minPayout conversion to USD up', async () => {
    const { client } = fakeClient(call, {
      code: MIN_PAYOUT_EXECUTOR_RUNTIME,
      baseFee: 1_000_000_001n,
      usdPerEth: 3_000_12345678n,
    });
    const quote = await quoteL1Operation(client, args);
    expect(quote.maxFeePerGas).toBe(1_162_500_001n);
    expect(quote.minPayout).toBe(419_856_477_693_083_455n);
  });

  it('uses a given executor kind without reading the code', async () => {
    const { client, getCode } = fakeClient(call, { code: '0x' });
    const quote = await quoteL1Operation(client, { ...args, executorKind: 'minPayout' });
    expect(getCode).not.toHaveBeenCalled();
    expect(quote.minPayout).toBe(611_701_200_000_000_000n);
  });

  it('throws when the simulation fails', async () => {
    const { client } = fakeClient({ status: 'failure', error: new Error('payout too low') });
    await expect(quoteL1Operation(client, args)).rejects.toThrow('L1 operation simulation failed: payout too low');
  });
});

describe('quoteL1OperationGas', () => {
  const args = {
    executor: EXECUTOR,
    gasUsed: 120_000n,
    ethUsdFeed: priceFeedForChainId(1n).toString() as Address,
  };

  it('prices the given gas as quoteL1Operation prices simulated gas, without a simulation', async () => {
    const { client, simulateBlocks } = fakeClient({});
    const quote = await quoteL1OperationGas(client, args);
    expect(simulateBlocks).not.toHaveBeenCalled();
    expect(quote).toEqual({
      maxFeePerGas: 3_100_000_000n,
      maxPriorityFeePerGas: PRIORITY_FEE,
      gasUsed: 120_000n,
      baseFeePerGas: BASE_FEE,
      usdPerEth: USD_PER_ETH,
      executorKind: 'gasCost',
      minPayout: 579_686_400_000_000_000n,
    });
  });

  it('prices the given gas for a minPayout executor', async () => {
    const { client } = fakeClient({}, { code: MIN_PAYOUT_EXECUTOR_RUNTIME });
    const quote = await quoteL1OperationGas(client, args);
    expect(quote).toMatchObject({ executorKind: 'minPayout', minPayout: 611_701_200_000_000_000n });
  });
});
