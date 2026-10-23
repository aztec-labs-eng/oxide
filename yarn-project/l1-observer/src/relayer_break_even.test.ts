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

import { parseManifest } from './deployment_manifest.js';
import { type RelayerPrice, readRelayerPrices } from './relayer_break_even.js';
import {
  DEPOSIT_SUBSIDY,
  MANIFEST_URL,
  TOKEN,
  WITHDRAWAL_SUBSIDY,
  ZERO_ADDRESS,
  deploymentOf,
  entry,
  manifestOf,
  releasesDocument,
} from './test_helpers.js';

const E18 = 10n ** 18n;
const GWEI = 10n ** 9n;
const FEED = '0x0000000000000000000000000000000000000201' as Address;
const FORWARDING_TABLE = '0x0000000000000000000000000000000000000202';
const OPERATION_EXECUTOR = '0x0000000000000000000000000000000000000203';
const NOW = 10_000n;
const SUSDS = '0x0000000000000000000000000000000000000204' as Address;
const SUSDS_PORTAL = '0x0000000000000000000000000000000000000205' as Address;
const SUSDS_WITHDRAWAL_SUBSIDY = '0x0000000000000000000000000000000000000206' as Address;
const SUSDS_DEPOSIT_SUBSIDY = '0x0000000000000000000000000000000000000207' as Address;
const WITH_SWEEPS = { forwardingTable: FORWARDING_TABLE, operationExecutor: OPERATION_EXECUTOR };

const minTip = (kind: string, value: bigint, tokenSymbol = 'USDC') => ({
  measure: 'minTip',
  kind,
  tokenSymbol,
  tokenDecimals: 18,
  value,
});
const breakEven = (kind: string, value: bigint, tokenSymbol = 'USDC') => ({
  measure: 'breakEven',
  kind,
  tokenSymbol,
  value,
});
const kindsOf = (prices: RelayerPrice[] | undefined) => prices?.map(price => price.kind);

describe('readRelayerPrices', () => {
  it('prices each withdrawal flow and each sweep intent that the forwarding table lists', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 60n), manifest });

    expect(failures).toEqual([]);
    expect(value.get('v1')).toEqual([
      minTip('withdrawal', 6_734_800_000_000_000_000n),
      minTip('frozen_notes_refund', 82_336_000_000_000_000_000n),
      minTip('frozen_deposit_refund', 71_794_000_000_000_000_000n),
      minTip('unprocessed_deposit_refund', 73_300_000_000_000_000_000n),
      breakEven('deposit', 1_089_943_502n),
      breakEven('update_metadata', 440_307_396n),
    ]);
  });

  it('prices the gas at the fee ceiling for a legacy OperationExecutor', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);

    const { value, failures } = await readRelayerPrices({
      client: fakeClient(NOW - 60n, LegacyOperationExecutorAbi),
      manifest,
    });

    expect(failures).toEqual([]);
    expect(value.get('v1')).toEqual([
      minTip('withdrawal', 15_434_800_000_000_000_000n),
      minTip('frozen_notes_refund', 166_336_000_000_000_000_000n),
      minTip('frozen_deposit_refund', 145_294_000_000_000_000_000n),
      minTip('unprocessed_deposit_refund', 148_300_000_000_000_000_000n),
      breakEven('deposit', 74_161_958n),
      breakEven('update_metadata', 0n),
    ]);
  });

  it('prices every bridge of a label with its own token and subsidies', async () => {
    const usdc = entry({ ...WITH_SWEEPS, feeToken: TOKEN });
    const susds = entry({
      ...WITH_SWEEPS,
      feeToken: TOKEN,
      portal: SUSDS_PORTAL,
      token: SUSDS,
      withdrawalSubsidy: SUSDS_WITHDRAWAL_SUBSIDY,
      depositSubsidy: SUSDS_DEPOSIT_SUBSIDY,
    });
    const manifest = parseManifest(MANIFEST_URL, releasesDocument([deploymentOf(usdc, susds)]));

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 60n), manifest });

    expect(failures).toEqual([]);
    const prices = value.get('v1')!;
    expect(prices.filter(price => price.tokenSymbol === 'sUSDS')).toEqual([
      minTip('withdrawal', 8_734_800_000_000_000_000n, 'sUSDS'),
      minTip('frozen_notes_refund', 84_336_000_000_000_000_000n, 'sUSDS'),
      minTip('frozen_deposit_refund', 73_794_000_000_000_000_000n, 'sUSDS'),
      minTip('unprocessed_deposit_refund', 75_300_000_000_000_000_000n, 'sUSDS'),
      breakEven('deposit', 148_323_917n, 'sUSDS'),
      breakEven('update_metadata', 0n, 'sUSDS'),
    ]);
    expect(prices.filter(price => price.tokenSymbol === 'USDC')).toHaveLength(6);
  });

  it('publishes only the withdrawal flows when the entry has no forwarding table', async () => {
    const manifest = manifestOf([entry({ operationExecutor: OPERATION_EXECUTOR })]);

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 60n), manifest });

    expect(failures).toEqual([]);
    expect(kindsOf(value.get('v1'))).toEqual([
      'withdrawal',
      'frozen_notes_refund',
      'frozen_deposit_refund',
      'unprocessed_deposit_refund',
    ]);
  });

  it('publishes only the sweep intents when the entry has no withdrawal subsidy', async () => {
    const manifest = manifestOf([entry({ ...WITH_SWEEPS, withdrawalSubsidy: ZERO_ADDRESS })]);

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 60n), manifest });

    expect(failures).toEqual([]);
    expect(value.get('v1')).toEqual([breakEven('deposit', 1_089_943_502n), breakEven('update_metadata', 440_307_396n)]);
  });

  it('fails the label when the price feed answer is stale', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 3_601n), manifest });

    expect(value.size).toBe(0);
    expect(failures.map(failure => failure.error.message)).toEqual([
      `the price feed ${FEED} answer is not positive or is stale`,
    ]);
  });

  it('skips a label that has no operationExecutor', async () => {
    const manifest = manifestOf([entry({ forwardingTable: FORWARDING_TABLE })]);

    const { value, failures } = await readRelayerPrices({ client: fakeClient(NOW - 60n), manifest });

    expect(failures).toEqual([]);
    expect(value.size).toBe(0);
  });

  it('skips only the kinds whose reads revert or return no data', async () => {
    const manifest = manifestOf([entry(WITH_SWEEPS)]);
    const client = fakeClient(NOW - 60n, OperationExecutorAbi, {
      exitGasCeiling: ([flow]) => {
        if (flow === 1) {
          throw new ContractFunctionRevertedError({ abi: [], functionName: 'exitGasCeiling' });
        }
        return EXIT_GAS_CEILINGS[flow as number];
      },
      SWEEP_GAS_DEPOSIT_CEILING: () => {
        throw new ContractFunctionZeroDataError({ functionName: 'SWEEP_GAS_DEPOSIT_CEILING' });
      },
    });

    const { value, failures } = await readRelayerPrices({ client, manifest });

    expect(failures).toEqual([]);
    expect(kindsOf(value.get('v1'))).toEqual([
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

    const { value, failures } = await readRelayerPrices({ client, manifest });

    expect(value.size).toBe(0);
    expect(failures.map(failure => failure.label)).toEqual(['v1']);
  });
});

const EXIT_GAS_CEILINGS = [290_000n, 2_800_000n, 2_450_000n, 2_500_000n];
const SWEEP_CONSTANTS: Record<string, bigint> = {
  SWEEP_GAS_DEPLOY_ALLOWANCE: 84_000n,
  SWEEP_GAS_DEPOSIT_CEILING: 270_000n,
  SWEEP_GAS_REGISTRATION_CEILING: 810_000n,
  SWEEP_GAS_METADATA_UPDATE_CEILING: 610_000n,
  SWEEP_GAS_USER_OP_CEILING: 740_000n,
};
const SWEEP_TIPS: Record<number, bigint> = { 1: E18 / 5n, 3: 0n };
const BALANCES: Record<Address, bigint> = {
  [WITHDRAWAL_SUBSIDY]: 5n * E18,
  [DEPOSIT_SUBSIDY]: 10n * E18,
  [SUSDS_WITHDRAWAL_SUBSIDY]: 0n,
  [SUSDS_DEPOSIT_SUBSIDY]: 0n,
};
const SUBSIDY_TOKENS: Record<Address, Address> = {
  [SUSDS_WITHDRAWAL_SUBSIDY]: SUSDS,
  [SUSDS_DEPOSIT_SUBSIDY]: SUSDS,
};
const SYMBOLS: Record<Address, string> = { [TOKEN]: 'USDC', [SUSDS]: 'sUSDS' };

function fakeClient(
  updatedAt: bigint,
  executorAbi: typeof OperationExecutorAbi | typeof LegacyOperationExecutorAbi = OperationExecutorAbi,
  overrides: Record<string, (args: readonly unknown[], address: Address) => unknown> = {},
): PublicClient {
  const executorCode = `0x00${toFunctionSelector(getAbiItem({ abi: executorAbi, name: 'execute' })).slice(2)}00`;
  const reads: Record<string, (args: readonly unknown[], address: Address) => unknown> = {
    PRICE_FEED: () => FEED,
    TOKEN: (_, address) => SUBSIDY_TOKENS[address] ?? TOKEN,
    symbol: (_, address) => SYMBOLS[address],
    TOKEN_DECIMALS: () => 18,
    decimals: () => 8,
    latestRoundData: () => [1n, 3_000n * 10n ** 8n, 0n, updatedAt, 1n],
    balanceOf: ([holder]) => BALANCES[holder as Address],
    $flowPricing: ([flow]) => [flow === 0 ? GWEI : 0n, 2n * E18],
    exitGasCeiling: ([flow]) => EXIT_GAS_CEILINGS[flow as number],
    $depositConfig: () => [E18 / 20n, E18, E18 / 10n],
    rowFor: ([token, intent]) => {
      if (SWEEP_TIPS[intent as number] === undefined) {
        throw new ContractFunctionRevertedError({ abi: [], functionName: 'rowFor' });
      }
      return [token, token, 0n, SWEEP_TIPS[intent as number]];
    },
    ...overrides,
  };
  return {
    estimateMaxPriorityFeePerGas: () => Promise.resolve((4n * GWEI) / 100n),
    getBlock: () => Promise.resolve({ number: 100n, timestamp: NOW, baseFeePerGas: 10n * GWEI }),
    getCode: () => Promise.resolve(executorCode),
    readContract: (call: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      const read = reads[call.functionName] ?? (() => SWEEP_CONSTANTS[call.functionName]);
      return new Promise(resolve => resolve(read(call.args ?? [], call.address)));
    },
  } as unknown as PublicClient;
}
