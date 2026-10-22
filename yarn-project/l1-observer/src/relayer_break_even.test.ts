import { OperationExecutorAbi } from '@oxide/l1-contracts/abis/OperationExecutor.js';
import { LegacyOperationExecutorAbi } from '@oxide/l1-contracts/legacy_operation_executor.js';

import { describe, expect, it } from '@jest/globals';
import {
  type Address,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  HttpRequestError,
  type PublicClient,
  getAbiItem,
  toFunctionSelector,
} from 'viem';

import { type RelayerPrice, readRelayerPrices } from './relayer_break_even.js';
import { TOKEN, WITHDRAWAL_SUBSIDY, entry, manifestOf } from './test_helpers.js';

const E18 = 10n ** 18n;
const GWEI = 10n ** 9n;
const FEED = '0x0000000000000000000000000000000000000201' as Address;
const OPERATION_EXECUTOR = '0x0000000000000000000000000000000000000203';
const NOW = 10_000n;

const minTip = (kind: string, value: bigint) => ({
  kind,
  tokenSymbol: 'USDC',
  tokenDecimals: 18,
  value,
});
const kindsOf = (prices: RelayerPrice[] | undefined) => prices?.map(price => price.kind);

describe('readRelayerPrices', () => {
  it('prices each withdrawal flow', async () => {
    const manifest = manifestOf([entry({ operationExecutor: OPERATION_EXECUTOR })]);

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 60n), manifest });

    expect(failures).toEqual([]);
    expect(value.get('v1')).toEqual([
      minTip('withdrawal', 1_765_000_000_000_000_000n),
      minTip('frozen_notes_refund', 68_782_000_000_000_000_000n),
      minTip('frozen_deposit_refund', 65_619_400_000_000_000_000n),
      minTip('unprocessed_deposit_refund', 66_372_400_000_000_000_000n),
    ]);
  });

  it('prices the gas at the fee ceiling for a legacy OperationExecutor', async () => {
    const manifest = manifestOf([entry({ operationExecutor: OPERATION_EXECUTOR })]);

    const { value, failures } = await readRelayerPrices({
      client: fakeClient(NOW - 60n, LegacyOperationExecutorAbi),
      manifest,
    });

    expect(failures).toEqual([]);
    expect(value.get('v1')).toEqual([
      minTip('withdrawal', 5_515_000_000_000_000_000n),
      minTip('frozen_notes_refund', 139_282_000_000_000_000_000n),
      minTip('frozen_deposit_refund', 132_969_400_000_000_000_000n),
      minTip('unprocessed_deposit_refund', 134_472_400_000_000_000_000n),
    ]);
  });

  it('fails the label when the price feed answer is stale', async () => {
    const manifest = manifestOf([entry({ operationExecutor: OPERATION_EXECUTOR })]);

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 3_601n), manifest });

    expect(value.size).toBe(0);
    expect(failures.map(failure => failure.error.message)).toEqual([
      `the price feed ${FEED} answer is not positive or is stale`,
    ]);
  });

  it('skips a label that has no operationExecutor', async () => {
    const manifest = manifestOf([entry()]);

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 60n), manifest });

    expect(failures).toEqual([]);
    expect(value.size).toBe(0);
  });

  it('skips only the kinds whose reads revert or return no data', async () => {
    const manifest = manifestOf([entry({ operationExecutor: OPERATION_EXECUTOR })]);
    const client = fakeClient(NOW - 60n, OperationExecutorAbi, {
      modeledTxGas: ([flow]) => {
        if (flow === 1) {
          throw new ContractFunctionRevertedError({ abi: [], functionName: 'modeledTxGas' });
        }
        return MODELED_GAS[flow as number];
      },
      $flowPricing: ([flow]) => {
        if (flow === 3) {
          throw new ContractFunctionZeroDataError({ functionName: '$flowPricing' });
        }
        return [flow === 0 ? GWEI : 0n, 2n * E18];
      },
    });

    const { value, failures } = await readRelayerPrices({ client, manifest });

    expect(failures).toEqual([]);
    expect(kindsOf(value.get('v1'))).toEqual(['withdrawal', 'frozen_deposit_refund']);
  });

  it('fails the label when a kind read has a transient RPC error', async () => {
    const manifest = manifestOf([entry({ operationExecutor: OPERATION_EXECUTOR })]);
    const client = fakeClient(NOW - 60n, OperationExecutorAbi, {
      modeledTxGas: () => {
        throw new HttpRequestError({ url: 'https://rpc.example', details: 'timeout' });
      },
    });

    const { value, failures } = await readRelayerPrices({ client, manifest });

    expect(value.size).toBe(0);
    expect(failures.map(failure => failure.label)).toEqual(['v1']);
  });
});

const MODELED_GAS = [125_000n, 2_350_000n, 2_245_000n, 2_270_000n];
const BALANCES: Record<Address, bigint> = { [WITHDRAWAL_SUBSIDY]: 5n * E18 };
const SYMBOLS: Record<Address, string> = { [TOKEN]: 'USDC' };

function fakeClient(
  updatedAt: bigint,
  executorAbi: typeof OperationExecutorAbi | typeof LegacyOperationExecutorAbi = OperationExecutorAbi,
  overrides: Record<string, (args: readonly unknown[], address: Address) => unknown> = {},
): PublicClient {
  const executorCode = `0x00${toFunctionSelector(getAbiItem({ abi: executorAbi, name: 'execute' })).slice(2)}00`;
  const reads: Record<string, (args: readonly unknown[], address: Address) => unknown> = {
    PRICE_FEED: () => FEED,
    TOKEN: () => TOKEN,
    symbol: (_, address) => SYMBOLS[address],
    TOKEN_DECIMALS: () => 18,
    decimals: () => 8,
    latestRoundData: () => [1n, 3_000n * 10n ** 8n, 0n, updatedAt, 1n],
    balanceOf: ([holder]) => BALANCES[holder as Address],
    $flowPricing: ([flow]) => [flow === 0 ? GWEI : 0n, 2n * E18],
    modeledTxGas: ([flow]) => MODELED_GAS[flow as number],
    ...overrides,
  };
  return {
    estimateMaxPriorityFeePerGas: () => Promise.resolve((4n * GWEI) / 100n),
    getBlock: () => Promise.resolve({ number: 100n, timestamp: NOW, baseFeePerGas: 10n * GWEI }),
    getCode: () => Promise.resolve(executorCode),
    readContract: (call: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      const read = reads[call.functionName];
      return new Promise(resolve => resolve(read(call.args ?? [], call.address)));
    },
  } as unknown as PublicClient;
}
