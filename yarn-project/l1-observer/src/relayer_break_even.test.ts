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

import { readBreakEvenBaseFees } from './relayer_break_even.js';
import {
  DEPOSIT_SUBSIDY,
  TOKEN,
  WITHDRAWAL_SUBSIDY,
  ZERO_ADDRESS,
  entry,
  manifestOf,
  portalTokensOf,
} from './test_helpers.js';

const E18 = 10n ** 18n;
const GWEI = 10n ** 9n;
const FEED = '0x0000000000000000000000000000000000000201' as Address;
const FORWARDING_TABLE = '0x0000000000000000000000000000000000000202';
const OPERATION_EXECUTOR = '0x0000000000000000000000000000000000000203';
const NOW = 10_000n;
const OTHER_TOKEN = '0x0000000000000000000000000000000000000204';
const TIPS = { withdrawal: E18, refund: 0n };
const WITH_SWEEPS = { forwardingTable: FORWARDING_TABLE, operationExecutor: OPERATION_EXECUTOR };

describe('readBreakEvenBaseFees', () => {
  it('prices each withdrawal flow and each sweep intent that the forwarding table lists', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);

    const { value, failures } = await readBreakEvenBaseFees({
      client: fakeClient(NOW - 60n),
      manifest,
      portalTokens: portalTokensOf(manifest),
      tips: { withdrawal: E18, refund: 0n },
    });

    expect(failures).toEqual([]);
    expect([...value.get('v1')!]).toEqual([
      ['withdrawal', 7_960_000_000n],
      ['frozen_notes_refund', 243_687_943n],
      ['frozen_deposit_refund', 256_956_198n],
      ['unprocessed_deposit_refund', 253_685_756n],
      ['deposit', 960_000_000n],
      ['update_metadata', 0n],
    ]);
  });

  it('prices the gas at the fee ceiling for a legacy OperationExecutor', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);

    const { value, failures } = await readBreakEvenBaseFees({
      client: fakeClient(NOW - 60n, LegacyOperationExecutorAbi),
      manifest,
      portalTokens: portalTokensOf(manifest),
      tips: { withdrawal: E18, refund: 0n },
    });

    expect(failures).toEqual([]);
    expect([...value.get('v1')!]).toEqual([
      ['withdrawal', 1_666_666_666n],
      ['frozen_notes_refund', 0n],
      ['frozen_deposit_refund', 0n],
      ['unprocessed_deposit_refund', 0n],
      ['deposit', 63_333_333n],
      ['update_metadata', 0n],
    ]);
  });

  it('publishes only the withdrawal flows when the entry has no forwarding table', async () => {
    const manifest = manifestOf([entry({ operationExecutor: OPERATION_EXECUTOR })]);

    const { value, failures } = await readBreakEvenBaseFees({
      client: fakeClient(NOW - 60n),
      manifest,
      portalTokens: portalTokensOf(manifest),
      tips: { withdrawal: E18, refund: 0n },
    });

    expect(failures).toEqual([]);
    expect([...value.get('v1')!.keys()]).toEqual([
      'withdrawal',
      'frozen_notes_refund',
      'frozen_deposit_refund',
      'unprocessed_deposit_refund',
    ]);
  });

  it('publishes only the sweep intents when the entry has no withdrawal subsidy', async () => {
    const manifest = manifestOf([entry({ ...WITH_SWEEPS, withdrawalSubsidy: ZERO_ADDRESS })]);

    const { value, failures } = await readBreakEvenBaseFees({
      client: fakeClient(NOW - 60n),
      manifest,
      portalTokens: portalTokensOf(manifest),
      tips: { withdrawal: E18, refund: 0n },
    });

    expect(failures).toEqual([]);
    expect([...value.get('v1')!]).toEqual([
      ['deposit', 960_000_000n],
      ['update_metadata', 0n],
    ]);
  });

  it('fails the label when the price feed answer is stale', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);

    const { value, failures } = await readBreakEvenBaseFees({
      client: fakeClient(NOW - 3_601n),
      manifest,
      portalTokens: portalTokensOf(manifest),
      tips: { withdrawal: 0n, refund: 0n },
    });

    expect(value.size).toBe(0);
    expect(failures.map(failure => failure.error.message)).toEqual([
      `the price feed ${FEED} answer is not positive or is stale`,
    ]);
  });

  it('skips a label that has no operationExecutor', async () => {
    const manifest = manifestOf([entry({ forwardingTable: FORWARDING_TABLE })]);

    const { value, failures } = await readBreakEvenBaseFees({
      client: fakeClient(NOW - 60n),
      manifest,
      portalTokens: portalTokensOf(manifest),
      tips: TIPS,
    });

    expect(failures).toEqual([]);
    expect(value.size).toBe(0);
  });

  it('skips a label that has no entry for the default token', async () => {
    const manifest = manifestOf([
      entry({ ...WITH_SWEEPS, feeToken: TOKEN }),
      entry({ ...WITH_SWEEPS, portal: OTHER_TOKEN, label: 'v2', token: OTHER_TOKEN, feeToken: TOKEN }),
    ]);

    const { value, failures } = await readBreakEvenBaseFees({
      client: fakeClient(NOW - 60n),
      manifest,
      portalTokens: portalTokensOf(manifest),
      tips: TIPS,
    });

    expect(failures).toEqual([]);
    expect([...value.keys()]).toEqual(['v1']);
  });

  it('skips only the kinds whose reads revert or return no data', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);
    const client = fakeClient(NOW - 60n, OperationExecutorAbi, {
      modeledTxGas: ([flow]) => {
        if (flow === 1) {
          throw new ContractFunctionRevertedError({ abi: [], functionName: 'modeledTxGas' });
        }
        return MODELED_GAS[flow as number];
      },
      SWEEP_GAS_DEPOSIT_CEILING: () => {
        throw new ContractFunctionZeroDataError({ functionName: 'SWEEP_GAS_DEPOSIT_CEILING' });
      },
    });

    const { value, failures } = await readBreakEvenBaseFees({
      client,
      manifest,
      portalTokens: portalTokensOf(manifest),
      tips: TIPS,
    });

    expect(failures).toEqual([]);
    expect([...value.get('v1')!.keys()]).toEqual([
      'withdrawal',
      'frozen_deposit_refund',
      'unprocessed_deposit_refund',
      'update_metadata',
    ]);
  });

  it('fails the label when a kind read has a transient RPC error', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);
    const client = fakeClient(NOW - 60n, OperationExecutorAbi, {
      SWEEP_GAS_DEPOSIT_CEILING: () => {
        throw new HttpRequestError({ url: 'https://rpc.example', details: 'timeout' });
      },
    });

    const { value, failures } = await readBreakEvenBaseFees({
      client,
      manifest,
      portalTokens: portalTokensOf(manifest),
      tips: TIPS,
    });

    expect(value.size).toBe(0);
    expect(failures.map(failure => failure.label)).toEqual(['v1']);
  });
});

const MODELED_GAS = [125_000n, 2_350_000n, 2_245_000n, 2_270_000n];
const SWEEP_CONSTANTS: Record<string, bigint> = {
  SWEEP_GAS_DEPLOY_ALLOWANCE: 84_000n,
  SWEEP_GAS_DEPOSIT_CEILING: 270_000n,
  SWEEP_GAS_REGISTRATION_CEILING: 810_000n,
  SWEEP_GAS_METADATA_UPDATE_CEILING: 610_000n,
  SWEEP_GAS_USER_OP_CEILING: 740_000n,
};
const SWEEP_TIPS: Record<number, bigint> = { 1: E18 / 5n, 3: 0n };
const BALANCES: Record<Address, bigint> = { [WITHDRAWAL_SUBSIDY]: 5n * E18, [DEPOSIT_SUBSIDY]: 10n * E18 };

function fakeClient(
  updatedAt: bigint,
  executorAbi: typeof OperationExecutorAbi | typeof LegacyOperationExecutorAbi = OperationExecutorAbi,
  overrides: Record<string, (args: readonly unknown[]) => unknown> = {},
): PublicClient {
  const executorCode = `0x00${toFunctionSelector(getAbiItem({ abi: executorAbi, name: 'execute' })).slice(2)}00`;
  const reads: Record<string, (args: readonly unknown[]) => unknown> = {
    PRICE_FEED: () => FEED,
    TOKEN: () => TOKEN,
    TOKEN_DECIMALS: () => 18,
    decimals: () => 8,
    latestRoundData: () => [1n, 3_000n * 10n ** 8n, 0n, updatedAt, 1n],
    balanceOf: ([holder]) => BALANCES[holder as Address],
    $flowPricing: ([flow]) => [flow === 0 ? GWEI : 0n, 2n * E18],
    modeledTxGas: ([flow]) => MODELED_GAS[flow as number],
    $depositConfig: () => [E18 / 20n, E18, E18 / 10n, 0n, 46_000n],
    rowFor: ([, intent]) => {
      if (SWEEP_TIPS[intent as number] === undefined) {
        throw new ContractFunctionRevertedError({ abi: [], functionName: 'rowFor' });
      }
      return [TOKEN, TOKEN, 0n, SWEEP_TIPS[intent as number]];
    },
    ...overrides,
  };
  return {
    estimateMaxPriorityFeePerGas: () => Promise.resolve((4n * GWEI) / 100n),
    getBlock: () => Promise.resolve({ timestamp: NOW }),
    getCode: () => Promise.resolve(executorCode),
    readContract: ({ functionName, args = [] }: { functionName: string; args?: readonly unknown[] }) => {
      const read = reads[functionName] ?? (() => SWEEP_CONSTANTS[functionName]);
      return new Promise(resolve => resolve(read(args)));
    },
  } as unknown as PublicClient;
}
